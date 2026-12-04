// The parse Worker's work (R96), kept apart from the Worker's message plumbing so it can be tested directly. Everything
// here may be slow on hostile text; it only ever runs inside the Worker, where the page's timers can stop it.
import { ensureSyntaxTree } from '@codemirror/language';
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { common, createLowlight } from 'lowlight';
import { defaultTreeAdapter, Parser, type DefaultTreeAdapterMap, type TreeAdapter } from 'parse5';
import { codeBlocksOf, htmlBlocksOf, languageOf } from './code-blocks';
import {
  DRAW_BUDGET, EXTRAS_TIMEOUT_MS, fnv1a, HIGHLIGHT_BLOCK_CHARS, HIGHLIGHT_DOC_CHARS, HIGHLIGHT_LINE_CHARS, HIGHLIGHT_MARGIN_MS, HIGHLIGHT_MAX_RANGES,
  HLJS_CLASS, HTML_BLOCK_CHARS, HTML_MAX_ATTRS, HTML_MAX_DEPTH, HTML_MAX_NODES, HTML_WORKER_BUDGET_MS, MAX_DOC_DEPTH, SOURCE_SYNTAX_BUDGET_MS, splitsPair,
  type DocJson, type HighlightPlan, type WorkerMessage,
} from './guard-protocol';
import { parseMdast, type SourceInfo } from './source';
import { sourceInput, sourceState } from './source-state';
import { buildSourceMap, type SourceMap } from './sourcemap';

const lowlight = createLowlight(common);

/**
 * R111: the DOM nodes (elements and text nodes) each node type's view draws for the node itself; its content is counted
 * node by node. renderer/weights.test.ts measures these against the real node views. A raw HTML block is counted here as
 * shown without a preview; a preview adds `PREVIEW_EXTRA` plus what parse5 built (htmlClearance).
 */
export const DRAWN: Readonly<Record<string, number>> = {
  doc: 1, paragraph: 1, heading: 1, blockquote: 1, code_block: 2, hr: 1, image: 2, hardbreak: 1, html: 2,
  bullet_list: 1, ordered_list: 1, list_item: 1, table: 2, table_header_row: 1, table_row: 1, table_header: 1, table_cell: 1,
  footnote_definition: 4, footnote_reference: 2,
  alert: 4, front_matter: 7, math_block: 7, mermaid: 7, html_block: 9,
};
/** A node type not in the table above (none today) is counted generously. */
const UNKNOWN_WEIGHT = 10;
/** A previewed raw HTML block draws the preview box and the "Show the HTML" disclosure in place of the plain note. */
export const PREVIEW_EXTRA = 2;
/** What each column of a table adds to the weight, beyond its cells (see drawnWeight). */
export const TABLE_COLUMN_WEIGHT = 3;

/**
 * R111: what the page draws for this document (every node at its view's weight, every mark on a text node as one more
 * element), and how deeply it nests (the document's children are at depth 1). ProseMirror also adds a trailing break to
 * an empty textblock, to one whose last line is empty, and to one that ends in an inline node other than text; after an
 * inline node it cannot edit into (an image, inline HTML, a footnote reference) Chromium gets a separator image as well.
 * Linear, iterative.
 */
export function drawnWeight(doc: PmNode): { weight: number; depth: number } {
  let weight = 0;
  let depth = 0;
  const stack: Array<[PmNode, number]> = [[doc, 0]];
  while (stack.length > 0) {
    const [node, d] = stack.pop()!;
    if (d > depth) depth = d;
    if (node.isText) {
      weight += 1 + node.marks.length;
      continue;
    }
    weight += DRAWN[node.type.name] ?? UNKNOWN_WEIGHT;
    // Table layout resolves the width of every column, at a cost beyond the cells' elements: measured in Chromium, one row
    // of 16,665 columns took 0.76–1.5 s where 7,140 rows of 2 columns (about as many elements) took 0.23 s.
    if (node.type.name === 'table') weight += TABLE_COLUMN_WEIGHT * (node.firstChild?.childCount ?? 0);
    if (node.isTextblock) {
      const last = node.lastChild;
      if (last === null || last.type.name === 'hardbreak' || (last.isText && (last.text ?? '').endsWith('\n'))) weight += 1;
      else if (!last.isText) weight += 2;
    }
    node.forEach((child) => stack.push([child, d + 1]));
  }
  return { weight, depth };
}

type MdText = { type: string; value?: unknown; meta?: unknown; children?: MdText[] };
// mdast nodes whose text the reader sees, one way or another (R106). Math's `meta` is the text on its opening `$$` line.
const TEXT_BEARING = new Set(['text', 'inlineCode', 'code', 'html', 'math', 'inlineMath', 'yaml']);
// Document nodes that show their original Markdown (the chips), and what other leaves stand for in the text.
const SOURCE_LEAVES = new Set(['front_matter', 'html_block', 'mermaid', 'math_block']);

const ALERT_MARKER = /\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i;
/** The first line of `s`, line ending included. */
const firstLine = (s: string) => { const eol = s.indexOf('\n'); return eol === -1 ? s : s.slice(0, eol + 1); };

/**
 * R106, no silent drops: true when every character of the Markdown's text-bearing values (text, inline code, code,
 * HTML, math, front matter) appears, in order, in the document's text stream plus what each chip shows. R113: a chip is
 * matched by its own `value` (from the same mdast node, so with the same tab expansion and U+FFFD; a Mermaid fence's info
 * string, which the reader never sees, is not part of it), and a math chip also by its opening line (the meta). An alert
 * stands for its source up to and including its marker line (an empty `>` line may come first), a line break for its
 * line ending (Milkdown drops the \r of a CRLF soft break). Greedy subsequence matching: linear in the two texts.
 */
export function coversText(root: unknown, doc: PmNode): boolean {
  const hay: string[] = [];
  doc.descendants((node) => {
    const name = node.type.name;
    if (node.isText) hay.push(node.text ?? '');
    else if (SOURCE_LEAVES.has(name)) {
      if (name === 'math_block') hay.push(firstLine(String(node.attrs.source ?? '')));
      hay.push(String(node.attrs.value ?? ''));
    } else if (name === 'alert') {
      const source = String(node.attrs.source ?? '');
      const m = ALERT_MARKER.exec(source);
      const end = m === null ? -1 : source.indexOf('\n', m.index);
      hay.push(m === null ? firstLine(source) : end === -1 ? source : source.slice(0, end + 1));
    } else if (name === 'hardbreak') hay.push('\r\n'); // a line break, however the file ends its lines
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
      if (typeof n.value === 'string' && !consume(n.value)) return false;
    }
    const kids = n.children ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return true;
}

export type Checked = { ok: true; doc: PmNode; info: SourceInfo; map: SourceMap; weight: number; depth: number };

/**
 * Runs the editor's own pipeline (text, syntax tree, document, source map). ok: false if anything throws, including a
 * dropped node (R98), or if the document lost any of the Markdown's text (R106). `weight` and `depth` are what the page
 * would have to draw (R111).
 */
export function parseChecked(parse: (markdown: string) => PmNode, text: string): Checked | { ok: false } {
  try {
    const info = sourceInput(text);
    const root = parseMdast(info.text);
    const doc = parse(info.text);
    const map = buildSourceMap(info, root, doc);
    if (!coversText(root, doc)) return { ok: false };
    return { ok: true, doc, info, map, ...drawnWeight(doc) };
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
  /** R112: no block is started once `now()` has passed this. */
  deadline?: number;
  now?: () => number;
};

/**
 * Highlighting for every code block, in document order, and the drawn elements it adds. A block is highlighted only if
 * its language is one the highlighter knows, it is at most 20,000 characters and no line is over 1,000. Highlighting
 * stops for the rest of the document once the next block would take it past 200,000 highlighted characters, 30,000
 * ranges or the drawn-element budget (each range draws a span, and splits the text into more text nodes; R101, R111), or
 * once the deadline has passed (R112). Each run of text takes its innermost hljs-* class; no range boundary splits a
 * surrogate pair.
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
  const blocks = codeBlocksOf(doc).map(({ node }): HighlightPlan['blocks'][number] => {
    if (stopped) return null;
    const code = node.textContent;
    const lang = languageOf(node.attrs.language);
    if (lang === null || !lowlight.registered(lang)) return null;
    if (code.length > HIGHLIGHT_BLOCK_CHARS || hasLongLine(code, HIGHLIGHT_LINE_CHARS)) return null;
    if (code.length > charsLeft || now() > deadline) { stopped = true; return null; }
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
  });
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

function deepestElement(node: P5['parentNode'], depth: number): number {
  let max = depth;
  for (const child of node.childNodes) {
    if (!defaultTreeAdapter.isElementNode(child)) continue;
    max = Math.max(max, deepestElement(child, depth + 1));
    if (child.nodeName === 'template') max = Math.max(max, deepestElement((child as P5['template']).content, depth + 1));
  }
  return max;
}

// R110, parse5-gate #0: Chromium's current parser builds the content of these differently from the specification parse5
// implements (its customizable select keeps every tag), so parse5's count says nothing about them. Any start or end tag
// naming one, in any case (`<selectedcontent` included), and the block is never cleared.
const SELECT_FAMILY = /<\/?(?:select|option|optgroup|datalist)/i;

/**
 * Builds one HTML block the way DOMPurify's DOMParser will on the page (a whole document from that string, scripting
 * off), stopping as soon as it creates a 2,001st node (elements, comments and text nodes all count; R110), gives an
 * element (`<body>`/`<html>` attribute merging included) a 65th attribute, or runs past `timeLeft`. Previewable only if
 * it finished with no element deeper than 64. A block over 20,000 characters, or naming the select family, is not
 * parsed at all. `nodes` is what it built.
 */
function clearOne(html: string, timeLeft: number, now: () => number): { ok: boolean; spent: number; nodes: number } {
  if (html.length > HTML_BLOCK_CHARS || SELECT_FAMILY.test(html)) return { ok: false, spent: 0, nodes: 0 };
  const start = now();
  let nodes = 0;
  const count = () => { if (++nodes > HTML_MAX_NODES) throw new TooComplex(); };
  const lastIsText = (parent: P5['parentNode'], before?: P5['childNode']) => {
    const kids = parent.childNodes;
    const at = before === undefined ? kids.length : kids.indexOf(before);
    const prev = at > 0 ? kids[at - 1] : undefined;
    return prev !== undefined && defaultTreeAdapter.isTextNode(prev);
  };
  const treeAdapter: TreeAdapter<P5> = {
    ...defaultTreeAdapter,
    createElement(tagName, namespaceURI, attrs) {
      count();
      if (attrs.length > HTML_MAX_ATTRS) throw new TooComplex();
      return defaultTreeAdapter.createElement(tagName, namespaceURI, attrs);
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
  try {
    const parser = new Parser<P5>({ treeAdapter, scriptingEnabled: false });
    let finished = true;
    for (let i = 0; i < html.length; i += HTML_CHUNK) {
      // eslint-disable-next-line no-restricted-syntax -- parse5's tokenizer, in the Worker: it builds an inert parse5 tree, never DOM
      parser.tokenizer.write(html.slice(i, i + HTML_CHUNK), false);
      if (now() - start > timeLeft) { finished = false; break; }
    }
    if (finished) {
      // eslint-disable-next-line no-restricted-syntax -- parse5's tokenizer, in the Worker: it builds an inert parse5 tree, never DOM
      parser.tokenizer.write('', true);
      ok = deepestElement(parser.document, 0) <= HTML_MAX_DEPTH;
    }
  } catch {
    ok = false; // over a limit, or anything parse5 could not do: not previewed
  }
  const spent = now() - start;
  return { ok: ok && spent <= timeLeft, spent, nodes };
}

export type HtmlOptions = { budget?: number; now?: () => number };

/**
 * R103/R110: for each raw HTML block, in document order (htmlBlocksOf), whether the page may preview it: at most 20,000
 * characters, none of the select family, and parse5 (the HTML standard's tree builder) built it within the limits, the document's parse5 time so far is within 300 ms, and its
 * preview fits what is left of the drawn-element budget (R111). `weight` is what the previews add.
 */
export function htmlClearance(doc: PmNode, o: HtmlOptions = {}): { cleared: boolean[]; weight: number } {
  const now = o.now ?? (() => performance.now());
  let budgetLeft = o.budget ?? DRAW_BUDGET - drawnWeight(doc).weight;
  let used = 0;
  let weight = 0;
  const cleared = htmlBlocksOf(doc).map((node) => {
    if (used >= HTML_WORKER_BUDGET_MS) return false;
    const { ok, spent, nodes } = clearOne(String(node.attrs.value), HTML_WORKER_BUDGET_MS - used, now);
    used += spent;
    const extra = PREVIEW_EXTRA + nodes;
    if (!ok || extra > budgetLeft) return false;
    budgetLeft -= extra;
    weight += extra;
    return true;
  });
  return { cleared, weight };
}

/**
 * R105: true when the Source view's own EditorState for this input (sourceState, the same lines and parser the view will
 * have) finishes its whole syntax tree within 150 ms.
 */
export function sourceSyntaxCleared(info: SourceInfo, now: () => number = () => performance.now()): boolean {
  const t0 = now();
  const state = sourceState(info, { syntax: true });
  const tree = ensureSyntaxTree(state, state.doc.length, SOURCE_SYNTAX_BUDGET_MS);
  return tree !== null && now() - t0 <= SOURCE_SYNTAX_BUDGET_MS;
}

/** R112: the Source answer for the raw text the page sent: cleared or not, for the string of this length and hash. */
export function sourceAnswer(raw: string, now: () => number = () => performance.now()): Extract<WorkerMessage, { type: 'source' }> {
  const info = sourceInput(raw);
  const syntax = attempt(() => sourceSyntaxCleared(info, now), false);
  return { type: 'source', syntax, length: info.text.length, hash: fnv1a(info.text) };
}

/** A category's answer, or its conservative default if working it out threw. */
const attempt = <T,>(work: () => T, fallback: T): T => { try { return work(); } catch { return fallback; } };

/**
 * Everything the Worker says about one text, in order (R109, R111, R112): 'parsed' with the document as JSON and its
 * source map (or without them, and nothing more, when it is over the drawn-element budget or too deep); then 'source'
 * (at most 150 ms of work), 'html' (at most 300 ms), and 'highlight' last, which stops between blocks before the
 * page's answers timer runs out, so a slow highlighter costs nothing else.
 */
export function answerText(parse: (markdown: string) => PmNode, text: string, post: (m: WorkerMessage) => void, now: () => number = () => performance.now()): void {
  const r = parseChecked(parse, text);
  if (!r.ok) { post({ type: 'parsed', ok: false }); return; }
  const over = r.weight > DRAW_BUDGET || r.depth > MAX_DOC_DEPTH;
  const doc = over ? null : (r.doc.toJSON() as DocJson);
  post({ type: 'parsed', ok: true, weight: r.weight, depth: r.depth, doc, map: over ? null : { coarse: r.map.coarse, blocks: r.map.blocks } });
  if (over) return;
  const deadline = now() + EXTRAS_TIMEOUT_MS - HIGHLIGHT_MARGIN_MS;
  post(attempt(() => sourceAnswer(text, now), { type: 'source', syntax: false, length: 0, hash: 0 }));
  let budget = DRAW_BUDGET - r.weight;
  const html = attempt(() => htmlClearance(r.doc, { budget, now }), null);
  post({ type: 'html', cleared: html?.cleared ?? null, weight: html?.weight ?? 0 });
  budget -= html?.weight ?? 0;
  const hl = attempt(() => planHighlight(r.doc, { budget, deadline, now }), null);
  post({ type: 'highlight', plan: hl?.plan ?? null, weight: hl?.weight ?? 0 });
}
