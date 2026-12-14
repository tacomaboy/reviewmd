// The parse Worker's work (R96), kept apart from the Worker's message plumbing so it can be tested directly. Everything
// here may be slow on hostile text; it only ever runs inside the Worker, where the page's timers can stop it.
import { ensureSyntaxTree } from '@codemirror/language';
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { common, createLowlight } from 'lowlight';
import { defaultTreeAdapter, html, Parser, type DefaultTreeAdapterMap, type TreeAdapter } from 'parse5';
import { codeBlocksOf, htmlBlocksOf, languageOf } from './code-blocks';
import {
  DRAW_BUDGET, EXTRAS_TIMEOUT_MS, fnv1a, HIGHLIGHT_BLOCK_CHARS, HIGHLIGHT_DOC_CHARS, HIGHLIGHT_LINE_CHARS, HIGHLIGHT_MARGIN_MS, HIGHLIGHT_MAX_RANGES,
  HIGHLIGHT_POST_EVERY_MS, HIGHLIGHT_SLOW_GRAMMARS, HIGHLIGHT_USUAL_MS_PER_CHAR2, HIGHLIGHT_WORST_MS_PER_CHAR2, HLJS_CLASS, HTML_BLOCK_CHARS, HTML_MAX_ATTRS, HTML_MAX_DEPTH, HTML_MAX_NODES, HTML_TABLE_SLOTS, HTML_WORKER_BUDGET_MS,
  MAX_ATTR_CHARS, MAX_DOC_DEPTH, SOURCE_NESTING_WORK, SOURCE_SYNTAX_BUDGET_MS, SOURCE_SYNTAX_RUN_CHARS, SOURCE_SYNTAX_RUN_MAX, SOURCE_SYNTAX_RUN_WORK, SOURCE_WINDOW_LINES,
  SOURCE_WINDOW_TOKENS, splitsPair,
  type DocJson, type HighlightPlan, type WorkerMessage,
} from './guard-protocol';
import { githubShape } from './renderer/github-shape';
import type { DocParser } from './renderer/schema';
import { parseMdast, type MdastRoot, type SourceInfo } from './source';
import { sourceInput, sourceState } from './source-state';
import { buildSourceMap, type SourceMap } from './sourcemap';
import { drawnWeight, hasPreviewImageWrapper, htmlBlockLevels, PREVIEW_EXTRA, PREVIEW_LEVELS } from './weights';

const lowlight = createLowlight(common);
const SLOW_GRAMMARS = new Set(HIGHLIGHT_SLOW_GRAMMARS);

export { DRAWN, drawnWeight, PREVIEW_EXTRA, TABLE_COLUMN_WEIGHT } from './weights';

type MdText = { type: string; value?: unknown; meta?: unknown; children?: MdText[] };
// mdast nodes whose text the reader sees, one way or another (R106). Math's `meta` is the text on its opening `$$` line.
const TEXT_BEARING = new Set(['text', 'inlineCode', 'code', 'html', 'math', 'inlineMath', 'yaml']);
// Document nodes that show their original Markdown (the chips), and what other leaves stand for in the text.
const SOURCE_LEAVES = new Set(['front_matter', 'html_block', 'mermaid', 'math_block']);
/**
 * F-22: Milkdown's remarkLineBreak turns every line ending in a text node, with the spaces and tabs just before it, into
 * one line break (its pattern is `(?<![\t ])[\t ]*(?:\r?\n|\r)`), so those spaces never reach the document. A character
 * reference (`&#10;`, `&#32;`) puts such a line ending, or such a space, inside a text node. The lookbehind starts a
 * match only at the first space of a run, so this is linear.
 */
const LINE_END_SPACE = /(?<![\t ])[\t ]+(?=[\r\n])/g;
/** The mdast nodes that reach remarkLineBreak as text: text, and inline math (remarkReviewMd draws it as its source). */
const LINE_BROKEN = new Set(['text', 'inlineMath']);

/**
 * R106, no silent drops: true when every character of the Markdown's text-bearing values (text, inline code, code,
 * HTML, math, front matter) appears, in order, in the document's text stream plus what each chip shows. R113: a chip is
 * matched by its own `value` (from the same mdast node, so with the same tab expansion and U+FFFD; a Mermaid fence's info
 * string, which the reader never sees, is not part of it), and a math chip also by the text on its opening line (its
 * `meta`, as the same mdast node has it: character references decoded). An alert stands for its marker line as the
 * mdast text had it (`marker`), a line break for its line ending (Milkdown drops the \r of a CRLF soft break). F-22: in
 * text and inline math (drawn as text), the spaces and tabs just before a line ending are not looked for, as Milkdown
 * drops them with the line ending (LINE_END_SPACE). R119: the tree is the one githubShape has shaped, so table cells
 * and footnote definitions GitHub hides are not looked for. Greedy subsequence matching: linear in the two texts.
 */
export function coversText(root: unknown, doc: PmNode): boolean {
  const hay: string[] = [];
  doc.descendants((node) => {
    const name = node.type.name;
    if (node.isText) hay.push(node.text ?? '');
    else if (SOURCE_LEAVES.has(name)) {
      if (name === 'math_block') hay.push(String(node.attrs.meta ?? ''));
      hay.push(String(node.attrs.value ?? ''));
    } else if (name === 'alert') hay.push(String(node.attrs.marker ?? ''));
    else if (name === 'hardbreak') hay.push('\r\n'); // a line break, however the file ends its lines
    else if (node.isLeaf && typeof node.attrs.value === 'string') hay.push(node.attrs.value); // inline HTML, shown as text
    return SOURCE_LEAVES.has(name) ? false : undefined;
  });
  const text = hay.join('');
  let at = 0;
  const consume = (s: string): boolean => {
    for (let i = 0; i < s.length; i++) {
      const found = text.indexOf(s[i]!, at);
      if (found === -1) return false;
      at = found + 1;
    }
    return true;
  };
  const stack: MdText[] = [root as MdText];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (TEXT_BEARING.has(n.type)) {
      if (n.type === 'math' && typeof n.meta === 'string' && !consume(n.meta)) return false;
      if (typeof n.value === 'string' && !consume(LINE_BROKEN.has(n.type) ? n.value.replace(LINE_END_SPACE, '') : n.value)) return false;
    }
    const kids = n.children ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return true;
}

export type Checked = { ok: true; doc: PmNode; info: SourceInfo; map: SourceMap; weight: number; depth: number; chars: number };

/** R116: the characters of every string attribute value in the document (addresses, titles, alt text, chip sources). Linear. */
export function attrChars(doc: PmNode): number {
  let chars = 0;
  const add = (attrs: Record<string, unknown>) => { for (const k in attrs) { const v = attrs[k]; if (typeof v === 'string') chars += v.length; } };
  doc.descendants((node) => {
    add(node.attrs);
    for (const mark of node.marks) add(mark.attrs);
  });
  return chars;
}

/**
 * Runs the editor's own pipeline (text, syntax tree, document, source map). ok: false if anything throws, including a
 * dropped node (R98), or if the document lost any of the Markdown's text (R106). `weight` and `depth` are what the page
 * would have to draw (R111, R120); `chars` is its string attribute text (R116). R122: the Markdown is parsed once (the
 * parser hands back the tree it built the document from); a plain parse function, as tests pass, gets a second parse.
 * R119: the tree is shaped as GitHub draws it before the source map and the coverage check read it.
 */
export function parseChecked(parse: DocParser | ((markdown: string) => PmNode), text: string): Checked | { ok: false } {
  try {
    const info = sourceInput(text);
    let root: unknown;
    let doc: PmNode;
    if ('withTree' in parse) ({ doc, root } = parse.withTree(info.text));
    else {
      root = parseMdast(info.text);
      doc = parse(info.text);
    }
    githubShape(root, info.text);
    const map = buildSourceMap(info, root as MdastRoot, doc);
    if (!coversText(root, doc)) return { ok: false };
    return { ok: true, doc, info, map, ...drawnWeight(doc), chars: attrChars(doc) };
  } catch {
    return { ok: false };
  }
}

function hasLongLine(code: string, max: number): boolean {
  let start = 0;
  for (;;) {
    const nl = code.indexOf('\n', start);
    const end = nl === -1 ? code.length : nl;
    if (end - start > max) return true;
    if (nl === -1) return false;
    start = nl + 1;
  }
}

type Hast = { type: string; value?: string; properties?: { className?: unknown }; children?: Hast[] };

/** Text nodes a code block of `len` characters becomes once `ranges` are marks: one per range, plus one per gap. */
function textNodesWith(ranges: ReadonlyArray<[number, number, number]>, len: number): number {
  let n = 0;
  let at = 0;
  for (const [from, to] of ranges) {
    if (from > at) n++;
    n++;
    at = to;
  }
  return at < len ? n + 1 : n;
}

/** Moves every boundary that falls inside a surrogate pair to after the pair, dropping ranges that become empty (R101). */
function snapToCodePoints(code: string, ranges: Array<[number, number, number]>): Array<[number, number, number]> {
  const snap = (b: number) => (splitsPair(code, b) ? b + 1 : b);
  const out: Array<[number, number, number]> = [];
  let at = 0;
  for (const [f, t, c] of ranges) {
    const from = Math.max(snap(f), at);
    const to = snap(t);
    if (to <= from) continue;
    const last = out[out.length - 1];
    if (last && last[1] === from && last[2] === c) last[1] = to;
    else out.push([from, to, c]);
    at = to;
  }
  return out;
}

export type HighlightOptions = {
  /** Drawn elements the highlighting may add (R111): each range's span, plus the text nodes the ranges split the code into. */
  budget?: number;
  /**
   * R112/R121: no block is started once `now()` has passed this, and none whose worst case (length² × its grammar's
   * measured rate, see HIGHLIGHT_SLOW_GRAMMARS) would run past it.
   */
  deadline?: number;
  now?: () => number;
  /**
   * R121: called with the plan so far (later blocks null) when a block finishes and 50 ms have passed since the last
   * call, and before a block whose worst case is 50 ms or more is started, if anything has finished since the last call.
   */
  progress?: (plan: HighlightPlan, weight: number) => void;
};

/**
 * Highlighting for every code block, in document order, and the drawn elements it adds. A block is highlighted only if
 * its language is one the highlighter knows, it is at most 20,000 characters and no line is over 1,000. Highlighting
 * stops for the rest of the document once the next block would take it past 200,000 highlighted characters, 30,000
 * ranges or the drawn-element budget (each range draws a span, and splits the text into more text nodes; R101, R111), or
 * once the deadline has passed (R112). R121: a block whose worst-case cost would cross the deadline is skipped (shown
 * plain) without being started; smaller blocks after it are still tried. Each run of text takes its innermost hljs-*
 * class; no range boundary splits a surrogate pair.
 */
export function planHighlight(doc: PmNode, o: HighlightOptions = {}): { plan: HighlightPlan; weight: number } {
  const now = o.now ?? (() => performance.now());
  const deadline = o.deadline ?? Infinity;
  const classes: string[] = [];
  const index = new Map<string, number>();
  const classIndex = (c: string) => {
    let i = index.get(c);
    if (i === undefined) { i = classes.length; classes.push(c); index.set(c, i); }
    return i;
  };
  let charsLeft = HIGHLIGHT_DOC_CHARS;
  let rangesLeft = HIGHLIGHT_MAX_RANGES;
  let budgetLeft = o.budget ?? DRAW_BUDGET - drawnWeight(doc).weight;
  let added = 0;
  let stopped = false;
  const all = codeBlocksOf(doc);
  const blocks: HighlightPlan['blocks'] = new Array<HighlightPlan['blocks'][number]>(all.length).fill(null);
  let posted = o.progress ? now() : 0;
  // R121: blocks finished since the plan was last posted.
  let unposted = false;
  const postSoFar = () => {
    o.progress!({ classes: classes.slice(), blocks: blocks.slice() }, added);
    posted = now();
    unposted = false;
  };
  const one = ({ node }: { node: PmNode }): HighlightPlan['blocks'][number] => {
    if (stopped) return null;
    const code = node.textContent;
    const lang = languageOf(node.attrs.language);
    if (lang === null || !lowlight.registered(lang)) return null;
    if (code.length > HIGHLIGHT_BLOCK_CHARS || hasLongLine(code, HIGHLIGHT_LINE_CHARS)) return null;
    const startedAt = now();
    if (code.length > charsLeft || startedAt > deadline) { stopped = true; return null; }
    const worstCase = code.length * code.length * (SLOW_GRAMMARS.has(lang) ? HIGHLIGHT_WORST_MS_PER_CHAR2 : HIGHLIGHT_USUAL_MS_PER_CHAR2);
    if (startedAt + worstCase > deadline) return null;
    // What is finished is posted before a block that may be slow is started, so it survives whatever that block costs.
    if (o.progress && unposted && worstCase >= HIGHLIGHT_POST_EVERY_MS) postSoFar();
    let tree: Hast;
    try { tree = lowlight.highlight(lang, code) as unknown as Hast; } catch { return null; }
    const raw: Array<[number, number, number]> = [];
    let at = 0;
    const walk = (n: Hast, cls: number | null) => {
      if (n.type === 'text') {
        const len = (n.value ?? '').length;
        if (cls !== null && len > 0) {
          const last = raw[raw.length - 1];
          if (last && last[1] === at && last[2] === cls) last[1] = at + len;
          else raw.push([at, at + len, cls]);
        }
        at += len;
        return;
      }
      let mine = cls;
      const names = n.properties?.className;
      if (Array.isArray(names)) {
        const c = names.find((x): x is string => typeof x === 'string' && HLJS_CLASS.test(x));
        if (c !== undefined) mine = classIndex(c);
      }
      for (const child of n.children ?? []) walk(child, mine);
    };
    walk(tree, null);
    if (at !== code.length) return null;
    const ranges = snapToCodePoints(code, raw);
    // build-marks #0: one span per range, and the text nodes the ranges split the code's single text node into.
    const extra = ranges.length + textNodesWith(ranges, code.length) - (code.length > 0 ? 1 : 0);
    if (ranges.length > rangesLeft || extra > budgetLeft) { stopped = true; return null; }
    charsLeft -= code.length;
    rangesLeft -= ranges.length;
    budgetLeft -= extra;
    added += extra;
    return { len: code.length, ranges };
  };
  for (let i = 0; i < all.length && !stopped; i++) {
    blocks[i] = one(all[i]!);
    if (blocks[i] !== null) unposted = true;
    if (o.progress && unposted && i + 1 < all.length && now() - posted >= HIGHLIGHT_POST_EVERY_MS) postSoFar();
  }
  return { plan: { classes, blocks }, weight: added };
}

/** The highlighting plan alone (see planHighlight). */
export function buildHighlightPlan(doc: PmNode, o: HighlightOptions = {}): HighlightPlan {
  return planHighlight(doc, o).plan;
}

type P5 = DefaultTreeAdapterMap;
class TooComplex extends Error {}
// parse5 is fed this many characters at a time, so a block that is slow to build is stopped on time (the tokenizer's
// duplicate-attribute check alone is quadratic in one tag's attributes).
const HTML_CHUNK = 1024;

/**
 * R128 (R120): the levels of layout Chromium builds for one element of a preview, where that is more than its one DOM
 * level. Measured in the e2e browser (chrome-headless-shell) on a bare page, as the deepest nesting that still renders:
 * div, blockquote, pre, figure, p, li, dd and headings 179-183 (ul > li 89 pairs, table > tbody > tr > td 95 tables,
 * so each of their elements is one level or less); inline elements over 440; open details 91, and 73 inside 40 list
 * levels (2 each); ruby with an annotation 44, and 29 inside 60 divs (4.2 each). Counted so, MAX_DOC_DEPTH keeps the
 * same margin for these as for the rest. A closed details can be opened, so it counts as open.
 *
 * F-10: a block inside an inline element (or inside anything not known to lay out as a block) costs Chromium anonymous
 * boxes around it: <span><div> pairs crash the e2e browser's tab at 30 on a bare page, six levels a pair, and at 28 in
 * a document; every inline wrapper tried (q, sup, sub, abbr, mark, small, kbd, picture, rt, time, var) and every block
 * tried inside a span (blockquote, figure, pre, h1, summary) did the same, and <span><details> pairs crashed at 24. So
 * such a block counts BLOCK_IN_INLINE more levels: a span and its div are six, and at most 12 pairs are cleared (2.3
 * times under the crash); a span and its open details are seven, at most 10 (2.4 times under).
 */
const LAYOUT_LEVELS: Readonly<Record<string, number>> = { ruby: 5, details: 2 };
const BLOCK_IN_INLINE = 4;
/** Elements that lay out as blocks (or list items, or tables) by default. */
const BLOCK = new Set([
  'address', 'article', 'aside', 'blockquote', 'caption', 'center', 'dd', 'details', 'dialog', 'dir', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr',
  'legend', 'li', 'listing', 'main', 'menu', 'nav', 'ol', 'p', 'plaintext', 'pre', 'search', 'section', 'summary',
  'table', 'ul', 'xmp',
]);
/** Parents a block sits in without anonymous boxes: blocks, table parts, and the document itself. */
const BLOCK_CONTEXT = new Set([...BLOCK, 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'colgroup', '#document', '#document-fragment', 'html', 'head', 'body']);
const oneLevel = () => 1;
const layoutLevels = (name: string, parent: string) => (LAYOUT_LEVELS[name] ?? 1) + (BLOCK.has(name) && !BLOCK_CONTEXT.has(parent) ? BLOCK_IN_INLINE : 0);

/** The deepest element below `node`, with levels based on each element and its parent. Omit `skip` and what it holds. */
function deepestElement(node: P5['parentNode'], depth: number, levels: (name: string, parent: string) => number, skip: P5['node'] | null): number {
  let max = depth;
  for (const child of node.childNodes) {
    if (child === skip || !defaultTreeAdapter.isElementNode(child)) continue;
    const at = depth + levels(child.nodeName, node.nodeName);
    max = Math.max(max, deepestElement(child, at, levels, skip));
    if (child.nodeName === 'template') max = Math.max(max, deepestElement((child as P5['template']).content, at, levels, skip));
  }
  return max;
}

/**
 * R292: an attribute read by the HTML standard's rules for parsing non-negative integers (leading whitespace, a sign,
 * then digits up to the first other character), or null where those rules give an error.
 */
function nonNegative(value: string | undefined): number | null {
  const m = value === undefined ? null : /^[\t\n\f\r ]*([+-]?)(\d+)/.exec(value);
  if (m === null) return null;
  const n = Number(m[2]);
  return m[1] === '-' && n !== 0 ? null : n;
}

const isHtml = (node: P5['childNode'] | P5['parentNode'], ...names: string[]): node is P5['element'] =>
  defaultTreeAdapter.isElementNode(node) && node.namespaceURI === html.NS.HTML && names.includes(node.tagName);
const attrOf = (el: P5['element'], name: string) => el.attrs.find((a) => a.name === name)?.value;

/**
 * R292: the grid one table asks the browser to build: its rows, where a rowspan past the last row of its group adds rows
 * (as Firefox and WebKit build them), times its columns. A row is as wide as its cells' colspans and the rowspans from
 * rows above still covering it, which bounds where the standard's table algorithm places its cells. Colspan is 1 to
 * 1,000; rowspan up to 65,534, and 0 spans to the end of its row group, at least two rows (as Firefox counts it). The
 * values are read as DOMPurify leaves them on the page: it trims every attribute (String.prototype.trim, which also
 * removes non-ASCII spaces such as U+00A0 and U+3000) before the browser reads the number.
 */
function tableGrid(table: P5['element']): number {
  const groups: P5['element'][][] = [];
  let loose: P5['element'][] = []; // rows directly in the table: parse5 wraps them in a tbody, so this is a safeguard
  for (const child of table.childNodes) {
    if (isHtml(child, 'tr')) { loose.push(child); continue; }
    if (loose.length > 0) { groups.push(loose); loose = []; }
    if (isHtml(child, 'thead', 'tbody', 'tfoot')) groups.push(child.childNodes.filter((row): row is P5['element'] => isHtml(row, 'tr')));
  }
  if (loose.length > 0) groups.push(loose);
  let rows = 0;
  let width = 0;
  for (const group of groups) {
    let height = group.length;
    let spans: Array<{ end: number; width: number }> = [];
    group.forEach((tr, y) => {
      spans = spans.filter((s) => s.end > y);
      let rowWidth = spans.reduce((sum, s) => sum + s.width, 0);
      for (const cell of tr.childNodes) {
        if (!isHtml(cell, 'td', 'th')) continue;
        const colspan = Math.min(Math.max(spanOf(cell, 'colspan') ?? 1, 1), 1000);
        const asked = spanOf(cell, 'rowspan');
        const rowspan = asked === null ? 1 : asked === 0 ? Math.max(2, group.length - y) : Math.min(asked, 65_534);
        rowWidth += colspan;
        height = Math.max(height, y + rowspan);
        if (rowspan > 1) spans.push({ end: y + rowspan, width: colspan });
      }
      width = Math.max(width, rowWidth);
    });
    rows += height;
  }
  return rows * width;
}

/** R292: a cell's colspan or rowspan attribute as the page's browser will read it (see tableGrid). */
const spanOf = (cell: P5['element'], name: 'colspan' | 'rowspan') => nonNegative(attrOf(cell, name)?.trim());

/** R292: the grid slots of every table below `node`, nested tables included. */
function tableSlots(node: P5['parentNode']): number {
  let slots = 0;
  for (const child of node.childNodes) {
    if (!defaultTreeAdapter.isElementNode(child)) continue;
    if (isHtml(child, 'table')) slots += tableGrid(child);
    slots += tableSlots(child);
  }
  return slots;
}

/** What DOMPurify's FORCE_BODY writes before the HTML on the page (R117), so the parser starts the block in the body. */
const BODY_MARKER = '<remove></remove>';

// R110, parse5-gate #0: Chromium's current parser builds the content of these differently from the specification parse5
// implements (its customizable select keeps every tag), so parse5's count says nothing about them. Any start or end tag
// naming one, in any case (`<selectedcontent` included), and the block is never cleared.
const SELECT_FAMILY = /<\/?(?:select|option|optgroup|datalist)/i;

/**
 * Builds one HTML block the way DOMPurify's DOMParser will on the page (a whole document from that string, scripting
 * off), stopping as soon as it creates a 2,001st node (elements, comments and text nodes all count; R110), gives an
 * element (`<body>`/`<html>` attribute merging included) a 65th attribute, or runs past `timeLeft`. Previewable only if
 * it finished with no element deeper than 64. A block over 20,000 characters, or naming the select family, is not
 * parsed at all. R117: a block whose tree holds a `template` is never cleared (its content is outside the page's
 * text check). R128: the page's string starts with DOMPurify's FORCE_BODY marker, so this one does too: the block is
 * built in the body, as on the page, and the caps describe that tree. The marker itself is not counted. `nodes` is
 * what the block built, with the image wrappers we reserve for rendering. `depth` is its deepest original element
 * (html is 1, body 2), and `layout` counts layout levels (LAYOUT_LEVELS) and those wrappers.
 */
function clearOne(source: string, timeLeft: number, now: () => number): { ok: boolean; spent: number; nodes: number; depth: number; layout: number; slots: number } {
  if (source.length > HTML_BLOCK_CHARS || SELECT_FAMILY.test(source)) return { ok: false, spent: 0, nodes: 0, depth: 0, layout: 0, slots: 0 };
  const start = now();
  let nodes = 0;
  const count = () => { if (++nodes > HTML_MAX_NODES) throw new TooComplex(); };
  const lastIsText = (parent: P5['parentNode'], before?: P5['childNode']) => {
    const kids = parent.childNodes;
    const at = before === undefined ? kids.length : kids.indexOf(before);
    const prev = at > 0 ? kids[at - 1] : undefined;
    return prev !== undefined && defaultTreeAdapter.isTextNode(prev);
  };
  // The marker element, once parse5 has made it (the first element named as the marker, while the marker is written).
  let marker: P5['node'] | null = null;
  let writingMarker = false;
  const treeAdapter: TreeAdapter<P5> = {
    ...defaultTreeAdapter,
    createElement(tagName, namespaceURI, attrs) {
      count();
      if (attrs.length > HTML_MAX_ATTRS || tagName.toLowerCase() === 'template') throw new TooComplex();
      const el = defaultTreeAdapter.createElement(tagName, namespaceURI, attrs);
      if (writingMarker && marker === null && tagName === 'remove') marker = el;
      return el;
    },
    createCommentNode(data) {
      count();
      return defaultTreeAdapter.createCommentNode(data);
    },
    insertText(parentNode, text) {
      if (!lastIsText(parentNode)) count(); // a new text node; otherwise the text joins the one before it
      defaultTreeAdapter.insertText(parentNode, text);
    },
    insertTextBefore(parentNode, text, referenceNode) {
      if (!lastIsText(parentNode, referenceNode)) count();
      defaultTreeAdapter.insertTextBefore(parentNode, text, referenceNode);
    },
    adoptAttributes(recipient, attrs) {
      defaultTreeAdapter.adoptAttributes(recipient, attrs);
      if (recipient.attrs.length > HTML_MAX_ATTRS) throw new TooComplex();
    },
  };
  let ok = false;
  let depth = 0;
  let layout = 0;
  let wrappers = 0;
  let slots = 0;
  try {
    const parser = new Parser<P5>({ treeAdapter, scriptingEnabled: false });
    writingMarker = true;
    // eslint-disable-next-line no-restricted-syntax -- parse5's tokenizer, in the Worker: it builds an inert parse5 tree, never DOM
    parser.tokenizer.write(BODY_MARKER, false);
    writingMarker = false;
    if (marker !== null) nodes--; // html, head and body count as they always did; the marker does not
    let finished = true;
    for (let i = 0; i < source.length; i += HTML_CHUNK) {
      // eslint-disable-next-line no-restricted-syntax -- parse5's tokenizer, in the Worker: it builds an inert parse5 tree, never DOM
      parser.tokenizer.write(source.slice(i, i + HTML_CHUNK), false);
      if (now() - start > timeLeft) { finished = false; break; }
    }
    if (finished) {
      // eslint-disable-next-line no-restricted-syntax -- parse5's tokenizer, in the Worker: it builds an inert parse5 tree, never DOM
      parser.tokenizer.write('', true);
      depth = deepestElement(parser.document, 0, oneLevel, marker);
      layout = deepestElement(parser.document, 0, (name, parent) => {
        const levels = layoutLevels(name, parent);
        if (!hasPreviewImageWrapper(name, parent)) return levels;
        wrappers++;
        return levels + 1;
      }, marker);
      ok = depth <= HTML_MAX_DEPTH;
      if (ok) slots = tableSlots(parser.document);
    }
  } catch {
    ok = false; // over a limit, or anything parse5 could not do: not previewed
  }
  const spent = now() - start;
  return { ok: ok && spent <= timeLeft, spent, nodes: nodes + wrappers, depth, layout, slots };
}

export type HtmlOptions = { budget?: number; now?: () => number };

/**
 * R103/R110: for each raw HTML block, in document order (htmlBlocksOf), whether the page may preview it: at most 20,000
 * characters, none of the select family, and parse5 (the HTML standard's tree builder) built it within the limits, the document's parse5 time so far is within 300 ms, and its
 * preview fits what is left of the drawn-element budget (R111) and, where the block sits, the depth cap (R120: the
 * chip's level, the preview box, and the preview's own levels down to its text; R128: counted in layout levels, so a
 * ruby is five, a details two, and F-10: a block inside an inline element four more). `weight` is what the previews add.
 */
export function htmlClearance(doc: PmNode, o: HtmlOptions = {}): { cleared: boolean[]; weight: number } {
  const now = o.now ?? (() => performance.now());
  let budgetLeft = o.budget ?? DRAW_BUDGET - drawnWeight(doc).weight;
  let slotsLeft = HTML_TABLE_SLOTS;
  let used = 0;
  let weight = 0;
  const levels = htmlBlockLevels(doc);
  const cleared = htmlBlocksOf(doc).map((node, i) => {
    if (used >= HTML_WORKER_BUDGET_MS) return false;
    const { ok, spent, nodes, layout, slots } = clearOne(String(node.attrs.value), HTML_WORKER_BUDGET_MS - used, now);
    used += spent;
    const extra = PREVIEW_EXTRA + nodes;
    // parse5's html and body are not drawn; the preview's elements start below the chip, its body and the preview box.
    const deepest = (levels[i] ?? MAX_DOC_DEPTH) + PREVIEW_LEVELS + Math.max(0, layout - 2);
    if (!ok || extra > budgetLeft || deepest > MAX_DOC_DEPTH || slots > slotsLeft) return false;
    budgetLeft -= extra;
    slotsLeft -= slots;
    weight += extra;
    return true;
  });
  return { cleared, weight };
}

/**
 * F-50: @lezer/markdown's HTML block kinds (HTMLBlockStyle in 1.8.3, the Source view's CommonMark parser): how each
 * starts and how it ends. The last, a lone tag, cannot interrupt a paragraph; the last two end at an empty line.
 */
const HTML_BLOCK_STYLES: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/^<(?:script|pre|style|textarea)(?:\s|>|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^\s*<!--/, /-->/],
  [/^\s*<\?/, /\?>/],
  [/^\s*<![A-Z]/, />/],
  [/^\s*<!\[CDATA\[/, /\]\]>/],
  [/^\s*<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i, /^[ \t]*$/],
  [/^\s*(?:<\/[a-z][\w-]*\s*>|<[a-z][\w-]*(\s+[a-z:_][\w-.]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*>)\s*$/i, /^[ \t]*$/],
];
const LONE_TAG = HTML_BLOCK_STYLES.length - 1;
/** F-50: more possible fences than this and the check stops following fences and HTML blocks (it counts every line). */
const MAX_FENCE_STATES = 8;

/** Characters whose inline parsers can scan the rest of a paragraph (F-50): `! & * < [ \ ] _` and the backtick. */
const scansOn = (c: number) => c === 33 || c === 38 || c === 42 || c === 60 || c === 91 || c === 92 || c === 93 || c === 95 || c === 96;

/**
 * R121, F-50: the longest stretch of the text that the Source view's Markdown parser could read as one paragraph, and
 * for stretches over SOURCE_SYNTAX_RUN_CHARS the largest (characters that can start inline syntax, counted by scansOn,
 * and spaces after a space) x (length).
 *
 * A stretch is consecutive lines with no empty line between them; lines are split exactly where CodeMirror splits them
 * (R112: a lone CR ends a line only when the text also has \n). A line that surely starts a new paragraph starts a new
 * stretch: a bullet item or an ATX heading at most three spaces in, and a numbered item where the parser surely reads
 * one (any number inside a numbered list whose paragraph is open; `1.` with text after it, at column 0 or inside an
 * open paragraph; any number at column 0 where no paragraph is open). Lines inside a fence or an HTML block are no
 * stretch at all.
 *
 * The parser's state is followed as a set of every state it could be in: ordinary Markdown, or a fence or HTML block
 * at the top level. A fence or HTML block that starts at column 0 is always one (every list item's text sits at least
 * one column in, and a quote's lines start with `>`), and its end is found with the parser's own rules; one that
 * starts one to three columns in may sit inside a list item instead, so both stay possible. A line is left out of a
 * stretch only when it is code or HTML in every possible state, so this never undercounts. Linear.
 */
export function runCheck(text: string): { longest: number; work: number } {
  const crSplits = text.includes('\n');
  let longest = 0;
  let work = 0;
  let run = 0;
  let scans = 0;
  // the possible states: ordinary Markdown (with what is known of its open paragraph), top-level fences, HTML blocks
  let n = true;
  let para: 0 | 1 | 2 = 0; // no paragraph open / one surely open / either
  let ol = false; // a numbered list surely holds the open paragraph
  let fences: Array<readonly [number, number]> = [];
  let html = 0;
  let lost = false;
  let start = 0;
  while (start < text.length) {
    let end = start;
    for (; end < text.length; end++) {
      const ch = text.charCodeAt(end);
      if (ch === 10 || (ch === 13 && crSplits)) break;
    }
    const next = end >= text.length ? end : end + (text.charCodeAt(end) === 13 && text.charCodeAt(end + 1) === 10 ? 2 : 1);
    let pos = start;
    let ind = 0;
    for (; pos < end; pos++) {
      const ch = text.charCodeAt(pos);
      if (ch === 9) ind += 4 - (ind % 4);
      else if (ch === 32 || ch === 13) ind++;
      else break;
    }
    const blank = pos === end;
    const c = blank ? -1 : text.charCodeAt(pos);
    const col0 = pos === start;
    let line: string | undefined;
    const lineText = () => (line ??= text.slice(start, end));
    // the run of c at pos, and whether only white space follows it: a fence's opening or closing line
    let runEnd = pos;
    while (runEnd < end && text.charCodeAt(runEnd) === c) runEnd++;
    let restBlank = true;
    for (let i = runEnd; i < end && restBlank; i++) { const ch = text.charCodeAt(i); restBlank = ch === 32 || ch === 9 || ch === 13; }
    let counted = false;
    let reset = blank;
    if (lost) {
      counted = !blank;
      reset ||= startsBlock(text, start, pos);
    } else {
      // the next possible states (`as`: they are set inside toN, which the compiler does not follow)
      let n2 = false as boolean;
      let para2 = 0 as 0 | 1 | 2;
      let ol2 = false as boolean;
      const fences2: Array<readonly [number, number]> = [];
      let html2 = 0;
      const toN = (p: 0 | 1 | 2, o: boolean) => {
        if (!n2) { n2 = true; para2 = p; ol2 = o; } else { if (para2 !== p) para2 = 2; ol2 &&= o; }
      };
      const toFence = (ch: number, len: number) => { if (!fences2.some(([a, b]) => a === ch && b === len)) fences2.push([ch, len]); };
      for (const [ch, len] of fences) {
        if (ind < 4 && c === ch && runEnd - pos >= len && restBlank) toN(0, false);
        else toFence(ch, len);
      }
      for (let t = 0; t < HTML_BLOCK_STYLES.length; t++) {
        if (!(html & (1 << t))) continue;
        if (HTML_BLOCK_STYLES[t]![1].test(lineText())) toN(0, false);
        else html2 |= 1 << t;
      }
      if (n && blank) toN(0, false);
      else if (n) {
        // a fence: three or more backticks or tildes; a backtick fence's info has no backtick
        let fence = (c === 96 || c === 126) && runEnd - pos >= 3 ? runEnd - pos : 0;
        if (c === 96) for (let i = runEnd; i < end && fence > 0; i++) if (text.charCodeAt(i) === 96) fence = 0;
        let kind = -1;
        if (c === 60) { const rest = text.slice(pos, end); kind = HTML_BLOCK_STYLES.findIndex(([open]) => open.test(rest)); }
        const endsAtOnce = kind >= 0 && HTML_BLOCK_STYLES[kind]![1].test(lineText());
        if (col0 && fence > 0) { toFence(c, fence); reset = true; }
        else if (col0 && kind >= 0 && (kind < LONE_TAG || para === 0)) {
          if (endsAtOnce) toN(0, false); else html2 |= 1 << kind;
          reset = true;
        } else {
          counted = true;
          // one to three columns in, it may be a top-level fence or HTML block, or one inside a list item
          if (fence > 0 && ind < 4) toFence(c, fence);
          if (kind >= 0 && ind < 4 && (kind < LONE_TAG || para !== 1) && !endsAtOnce) html2 |= 1 << kind;
          let p: 0 | 1 | 2 = 2;
          let o = false;
          const marker = ind <= 3 && !hasTab(text, start, pos) ? orderedMarker(text, pos, end) : -1;
          if (marker >= 0) {
            let content = marker;
            while (content < end && (text.charCodeAt(content) === 32 || text.charCodeAt(content) === 9)) content++;
            const one = marker - pos === 2 && c === 49;
            const sure = (col0 || para === 1) && (ol || (one && content < end) || (col0 && para === 0));
            if (sure) {
              reset = true;
              if (content < end && content - marker <= 4 && !hasTab(text, marker, content) && plainStart(text, content, end)) { p = 1; o = true; }
            }
          } else if (startsBlock(text, start, pos)) reset = true;
          else if (plainStart(text, pos, end)) {
            if (para === 1) { p = 1; o = ol; } else if (col0) p = 1;
          }
          toN(p, o);
        }
      }
      if (fences2.length > MAX_FENCE_STATES) {
        lost = true;
        n = true; para = 2; ol = false; fences = []; html = 0;
      } else {
        n = n2; para = para2; ol = ol2; fences = fences2; html = html2;
      }
    }
    if (reset || !counted) { run = 0; scans = 0; }
    if (counted) {
      for (let i = start; i < end; i++) {
        const ch = text.charCodeAt(i);
        if (scansOn(ch) || (ch === 32 && i > start && text.charCodeAt(i - 1) === 32)) scans++;
      }
      run += next - start;
      if (run > longest) longest = run;
      if (run > SOURCE_SYNTAX_RUN_CHARS && scans * run > work) work = scans * run;
    }
    start = next;
  }
  return { longest, work };
}

/** The longest stretch runCheck finds. */
export const longestRun = (text: string): number => runCheck(text).longest;

const hasTab = (text: string, from: number, to: number) => { for (let i = from; i < to; i++) if (text.charCodeAt(i) === 9) return true; return false; };

/** The end of a numbered-list marker at `at` (one to nine digits, `.` or `)`, then white space or the line's end), or -1. */
function orderedMarker(text: string, at: number, end: number): number {
  let i = at;
  while (i < end && i - at < 10 && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
  if (i === at || i - at > 9 || i >= end) return -1;
  const d = text.charCodeAt(i);
  if (d !== 46 && d !== 41) return -1;
  const after = text.charCodeAt(i + 1);
  return i + 1 >= end || after === 32 || after === 9 || after === 13 ? i + 1 : -1;
}

/**
 * F-50: true when a line whose first character that is not a space is at `at` can only be paragraph text: it starts
 * no block (quote, list item, rule, heading, fence, HTML, setext underline). Unsure lines are false.
 */
function plainStart(text: string, at: number, end: number): boolean {
  const c = text.charCodeAt(at);
  if (c >= 0x80 || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) return true;
  if (c >= 48 && c <= 57) return orderedMarker(text, at, end) === -1;
  if (c === 42 || c === 45 || c === 43 || c === 95 || c === 61) {
    // * - + _ =: not a bullet (one of them and white space), and something else on the line (not a rule or an underline)
    const after = text.charCodeAt(at + 1);
    if (at + 1 >= end || after === 32 || after === 9 || after === 13) return false;
    for (let i = at + 1; i < end; i++) { const ch = text.charCodeAt(i); if (ch !== c && ch !== 32 && ch !== 9 && ch !== 13) return true; }
    return false;
  }
  if (c === 96 || c === 126) return at + 2 >= end || text.charCodeAt(at + 1) !== c || text.charCodeAt(at + 2) !== c;
  return '[!\\&"\'(),.:;?@$%^{}/|'.includes(String.fromCharCode(c));
}

/** True when the line at `start`, whose first character that is not a space is at `at`, starts a bullet item or an ATX heading. */
function startsBlock(text: string, start: number, at: number): boolean {
  if (at - start > 3) return false;
  for (let i = start; i < at; i++) if (text.charCodeAt(i) !== 32) return false; // only spaces may indent it
  const c = text.charCodeAt(at);
  const after = (i: number) => { const n = text.charCodeAt(i); return n === 32 || n === 9; };
  if (c === 45 || c === 42 || c === 43) {
    // "- x": a marker, a space, and something after it
    if (!after(at + 1)) return false;
    let i = at + 2;
    while (after(i)) i++;
    const n = text.charCodeAt(i);
    return i < text.length && n !== 10 && n !== 13;
  }
  if (c === 35) {
    let i = at;
    while (text.charCodeAt(i) === 35) i++;
    return i - at <= 6 && (i >= text.length || after(i) || text.charCodeAt(i) === 10 || text.charCodeAt(i) === 13);
  }
  return false;
}

/**
 * R127: how much work the open list and quote levels can make for the Source view's Markdown parser: for every line,
 * the levels that can be open on it, summed. The parser checks every open level on every line, and it reads a run of
 * empty lines in a single step that cannot be stopped, so 3,999 nested list items followed by 60,000 empty lines kept
 * it busy for seconds while the paragraph check saw nothing long.
 *
 * A line can open at most one level per marker at its start (`>`, a bullet, a number) and, by indentation, one per
 * two columns before them (a nested item sits at least two columns in; a tab counts four). After an empty line, a line
 * closes every level deeper than that; without one it may continue what is open (so the larger number stands), and
 * empty lines leave everything open. This never tracks fences or other state a parser could disagree about, so it
 * never undercounts. Linear.
 */
export function nestingWork(text: string): number {
  const blankAt = (i: number, end: number) => i >= end || (text.charCodeAt(i) === 13 && i + 1 === end);
  const spaceAt = (i: number, end: number) => i >= end || text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9 || text.charCodeAt(i) === 13;
  let work = 0;
  let open = 0;
  let afterBlank = true;
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? text.length : nl;
    let i = start;
    let indent = 0;
    for (; i < end; i++) {
      const c = text.charCodeAt(i);
      if (c === 32) indent++;
      else if (c === 9) indent += 4;
      else break;
    }
    const blank = blankAt(i, end);
    if (!blank) {
      let levels = indent >> 1;
      for (;;) {
        const c = text.charCodeAt(i);
        let next = -1;
        if (c === 62 /* > */) next = i + 1;
        else if ((c === 45 || c === 42 || c === 43) && spaceAt(i + 1, end)) next = i + 1; // - * +
        else if (c >= 48 && c <= 57) {
          let j = i;
          while (j < end && j - i < 9 && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57) j++;
          const d = text.charCodeAt(j);
          if ((d === 46 || d === 41) && spaceAt(j + 1, end)) next = j + 1; // 1. or 1)
        }
        if (next === -1 || i >= end) break;
        levels++;
        i = next;
        while (i < end && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i++;
      }
      open = afterBlank ? levels : Math.max(open, levels);
    }
    work += open;
    afterBlank = blank;
    start = nl === -1 ? text.length : nl + 1;
  }
  return work;
}

type SourceTree = NonNullable<ReturnType<typeof ensureSyntaxTree>>;

/** R126: the largest sum of any `window` consecutive entries of `counts`. A sliding sum: linear. */
export function densestWindow(counts: ArrayLike<number>, window: number): number {
  let sum = 0;
  let max = 0;
  for (let i = 0; i < counts.length; i++) {
    sum += counts[i]!;
    if (i >= window) sum -= counts[i - window]!;
    if (sum > max) max = sum;
  }
  return max;
}

/**
 * R126: for each of the state's lines (as CodeMirror splits them), how many syntax tree nodes cover it. Every token
 * CodeMirror draws on a line is the text of one node on that line, or the text between a node's children there, so
 * this bounds what the line can draw (a node that spans many lines counts on each, as it is drawn on each). One pass
 * over the tree; a node's lines are recorded as a start and an end, then summed, so a node costs the same however
 * many lines it covers. Linear in the tree and the lines.
 */
function nodesPerLine(state: ReturnType<typeof sourceState>, tree: SourceTree): Int32Array {
  const doc = state.doc;
  const marks = new Int32Array(doc.lines + 2);
  let line = doc.line(1);
  tree.iterate({
    enter: (node) => {
      if (node.type.isTop) return;
      // Nodes are entered in the order they start, so the line only ever moves forward.
      while (node.from > line.to && line.number < doc.lines) line = doc.line(line.number + 1);
      const end = node.to > node.from ? node.to - 1 : node.to;
      const last = end <= line.to ? line.number : doc.lineAt(end).number;
      marks[line.number - 1]!++;
      marks[last]!--;
    },
  });
  const counts = new Int32Array(doc.lines);
  let open = 0;
  for (let i = 0; i < counts.length; i++) {
    open += marks[i]!;
    counts[i] = open;
  }
  return counts;
}

/**
 * R126: the most syntax tree nodes any SOURCE_WINDOW_LINES consecutive lines of this input hold, on its finished syntax
 * tree (however long that takes: the Worker asks only through sourceSyntaxCleared, which bounds the parse first).
 */
export function sourceTokenWindow(info: SourceInfo): number {
  const state = sourceState(info, { syntax: true });
  const tree = ensureSyntaxTree(state, state.doc.length, 60_000);
  return tree === null ? Infinity : densestWindow(nodesPerLine(state, tree), SOURCE_WINDOW_LINES);
}

/**
 * R105: true when the Source view's own EditorState for this input (sourceState, the same lines and parser the view will
 * have) finishes its whole syntax tree within 150 ms. Building the state is inside the timed region (R121). R126: and
 * no window of lines the view can draw at once holds more syntax tokens than SOURCE_WINDOW_TOKENS. The count walks a
 * tree that was built inside the budget, once, so it is bounded by the same budget's worth of nodes.
 */
export function sourceSyntaxCleared(info: SourceInfo, now: () => number = () => performance.now()): boolean {
  const t0 = now();
  const state = sourceState(info, { syntax: true });
  const tree = ensureSyntaxTree(state, state.doc.length, SOURCE_SYNTAX_BUDGET_MS);
  if (tree === null || now() - t0 > SOURCE_SYNTAX_BUDGET_MS) return false;
  return densestWindow(nodesPerLine(state, tree), SOURCE_WINDOW_LINES) <= SOURCE_WINDOW_TOKENS;
}

export type AnswerOptions = {
  now?: () => number;
  /** R121: the page's random key for the Source hash. */
  seed?: number;
  /** For tests: stands in for the Source check (to make it slow). */
  work?: { source?: typeof sourceAnswer };
};

/**
 * R112/R121: the Source answer for the raw text the page sent: cleared or not, for the string of this length and seeded
 * hash. A text with a paragraph that could be over SOURCE_SYNTAX_RUN_CHARS (F-50: unless it is at most
 * SOURCE_SYNTAX_RUN_MAX and few of its characters can start inline syntax), or (R127) whose open list and quote levels
 * add up to more than SOURCE_NESTING_WORK over its lines, is answered "plain" by linear checks, without the Markdown
 * state ever being built.
 */
export function sourceAnswer(raw: string, o: AnswerOptions = {}): Extract<WorkerMessage, { type: 'source' }> {
  const info = sourceInput(raw);
  const runs = runCheck(info.text);
  const syntax = runs.longest <= SOURCE_SYNTAX_RUN_MAX && runs.work <= SOURCE_SYNTAX_RUN_WORK && nestingWork(info.text) <= SOURCE_NESTING_WORK
    && attempt(() => sourceSyntaxCleared(info, o.now), false);
  return { type: 'source', syntax, length: info.text.length, hash: fnv1a(info.text, o.seed ?? 0) };
}

/** A category's answer, or its conservative default if working it out threw. */
const attempt = <T,>(work: () => T, fallback: T): T => { try { return work(); } catch { return fallback; } };

/**
 * Everything the Worker says about one text (R109, R111, R116, R121): 'parsed' with the document as JSON and its source
 * map (or without them, and nothing more, when it is over the drawn-element budget, too deep, or carries too much
 * attribute text). A document that cannot be posted (the browser could not copy it) is answered at once as a failed
 * parse. Then each category as soon as it is done: 'html' first (hard-bounded: at most 300 ms), 'source' (linear checks,
 * then at most about 150 ms), and 'highlight' last, posted again as blocks finish and stopping before the page's
 * answers timer runs out. A slow category costs the ones before it nothing, and (R127) an earlier category that
 * overruns takes nothing from highlighting's own window; if highlighting throws, the last plan it posted stands.
 */
export function answerText(parse: DocParser | ((markdown: string) => PmNode), text: string, post: (m: WorkerMessage) => void, o: AnswerOptions = {}): void {
  const now = o.now ?? (() => performance.now());
  const r = parseChecked(parse, text);
  if (!r.ok) { post({ type: 'parsed', ok: false }); return; }
  const over = r.weight > DRAW_BUDGET || r.depth > MAX_DOC_DEPTH || r.chars > MAX_ATTR_CHARS;
  try {
    const doc = over ? null : (r.doc.toJSON() as DocJson);
    post({ type: 'parsed', ok: true, weight: r.weight, depth: r.depth, chars: r.chars, doc, map: over ? null : { coarse: r.map.coarse, blocks: r.map.blocks, quoteRuns: r.map.quoteRuns } });
  } catch {
    // R116: "Data cannot be cloned, out of memory" and the like: say so now instead of leaving the page to its timer.
    post({ type: 'parsed', ok: false });
    return;
  }
  if (over) return;
  // An answer that cannot be posted keeps its conservative default on the page.
  const say = (m: WorkerMessage) => { try { post(m); } catch { /* nothing to add */ } };
  const parsedAt = now();
  const deadline = parsedAt + EXTRAS_TIMEOUT_MS - HIGHLIGHT_MARGIN_MS;
  let budget = DRAW_BUDGET - r.weight;
  const html = attempt(() => htmlClearance(r.doc, { budget, now }), null);
  say({ type: 'html', cleared: html?.cleared ?? null, weight: html?.weight ?? 0 });
  budget -= html?.weight ?? 0;
  say(attempt(() => (o.work?.source ?? sourceAnswer)(text, { now, seed: o.seed }), { type: 'source', syntax: false, length: 0, hash: 0 }));
  // R127: if highlighting throws part of the way, what it had posted stands.
  let last: { plan: HighlightPlan; weight: number } | null = null;
  const progress = (plan: HighlightPlan, weight: number) => {
    last = { plan, weight };
    say({ type: 'highlight', plan, weight, more: true });
  };
  const hl = attempt(() => {
    // R127: highlighting keeps the window it was planned to have. Time the earlier categories took beyond their own
    // limits (300 ms for previews, 150 ms for the Source check) is not taken from it: its deadline moves by that much.
    const overrun = Math.max(0, now() - parsedAt - (HTML_WORKER_BUDGET_MS + SOURCE_SYNTAX_BUDGET_MS));
    return planHighlight(r.doc, { budget, deadline: deadline + overrun, now, progress });
  }, null) ?? (last as { plan: HighlightPlan; weight: number } | null);
  say({ type: 'highlight', plan: hl?.plan ?? null, weight: hl?.weight ?? 0, more: false });
}
