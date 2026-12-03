// The parse Worker's work (R96), kept apart from the Worker's message plumbing so it can be tested directly. Everything
// here may be slow on hostile text; it only ever runs inside the Worker, where the page's timers can stop it.
import { ensureSyntaxTree } from '@codemirror/language';
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { common, createLowlight } from 'lowlight';
import { defaultTreeAdapter, Parser, type DefaultTreeAdapterMap, type TreeAdapter } from 'parse5';
import { codeBlocksOf, htmlBlocksOf, languageOf } from './code-blocks';
import {
  HIGHLIGHT_BLOCK_CHARS, HIGHLIGHT_DOC_CHARS, HIGHLIGHT_LINE_CHARS, HIGHLIGHT_MAX_RANGES, HLJS_CLASS, HTML_MAX_ATTRS, HTML_MAX_DEPTH, HTML_MAX_ELEMENTS,
  HTML_WORKER_BUDGET_MS, NODE_BUDGET, SOURCE_SYNTAX_BUDGET_MS, splitsPair, type HighlightPlan,
} from './guard-protocol';
import { analyzeSource, parseMdast } from './source';
import { sourceState } from './source-state';
import { buildSourceMap } from './sourcemap';

const lowlight = createLowlight(common);

/** Every node the page will draw for this document, text nodes included (R102). Linear. */
export function countNodes(doc: PmNode): number {
  let n = 1;
  doc.descendants(() => { n++; });
  return n;
}

type MdText = { type: string; value?: unknown; meta?: unknown; children?: MdText[] };
// mdast nodes whose text the reader sees, one way or another (R106). Math's `meta` is the text on its opening `$$` line.
const TEXT_BEARING = new Set(['text', 'inlineCode', 'code', 'html', 'math', 'inlineMath', 'yaml']);
// Document nodes that show their original Markdown (the chips), and what other leaves stand for in the text.
const SOURCE_LEAVES = new Set(['front_matter', 'html_block', 'mermaid', 'math_block']);

/**
 * R106, no silent drops: true when every character of the Markdown's text-bearing values (text, inline code, code,
 * HTML, math, front matter) appears, in order, in the document's text stream plus the chips' source. An alert stands for
 * its marker line, a line break for its line ending (Milkdown drops the \r of a CRLF soft break). Greedy subsequence matching: linear in the two texts.
 */
export function coversText(root: unknown, doc: PmNode): boolean {
  const hay: string[] = [];
  doc.descendants((node) => {
    const name = node.type.name;
    if (node.isText) hay.push(node.text ?? '');
    else if (SOURCE_LEAVES.has(name)) hay.push(String(node.attrs.source ?? ''));
    else if (name === 'alert') {
      const source = String(node.attrs.source ?? '');
      const eol = source.indexOf('\n');
      hay.push(eol === -1 ? source : source.slice(0, eol + 1));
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

/**
 * Runs the editor's own pipeline (text, syntax tree, document, source map). ok: false if anything throws, including a
 * dropped node (R98), or if the document lost any of the Markdown's text (R106). `nodes` is what the page would have to
 * draw (R102).
 */
export function parseChecked(parse: (markdown: string) => PmNode, text: string): { ok: true; doc: PmNode; text: string; nodes: number } | { ok: false } {
  try {
    const info = analyzeSource(text);
    const root = parseMdast(info.text);
    const doc = parse(info.text);
    buildSourceMap(info, root, doc);
    if (!coversText(root, doc)) return { ok: false };
    return { ok: true, doc, text: info.text, nodes: countNodes(doc) };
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

/**
 * Highlighting for every code block, in document order. A block is highlighted only if its language is one the
 * highlighter knows, it is at most 20,000 characters and no line is over 1,000. Highlighting stops for the rest of the
 * document once the next block would take it past 200,000 highlighted characters, 30,000 ranges, or (with the extra text
 * nodes its marks split the code into) `NODE_BUDGET` drawn nodes, counting from `nodes` (R101, R102). Each run of text
 * takes its innermost hljs-* class; no range boundary splits a surrogate pair.
 */
export function buildHighlightPlan(doc: PmNode, nodes: number = countNodes(doc)): HighlightPlan {
  const classes: string[] = [];
  const index = new Map<string, number>();
  const classIndex = (c: string) => {
    let i = index.get(c);
    if (i === undefined) { i = classes.length; classes.push(c); index.set(c, i); }
    return i;
  };
  let charsLeft = HIGHLIGHT_DOC_CHARS;
  let rangesLeft = HIGHLIGHT_MAX_RANGES;
  let nodesLeft = NODE_BUDGET - nodes;
  let stopped = false;
  const blocks = codeBlocksOf(doc).map(({ node }): HighlightPlan['blocks'][number] => {
    if (stopped) return null;
    const code = node.textContent;
    const lang = languageOf(node.attrs.language);
    if (lang === null || !lowlight.registered(lang)) return null;
    if (code.length > HIGHLIGHT_BLOCK_CHARS || hasLongLine(code, HIGHLIGHT_LINE_CHARS)) return null;
    if (code.length > charsLeft) { stopped = true; return null; }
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
    const extra = textNodesWith(ranges, code.length) - (code.length > 0 ? 1 : 0);
    if (ranges.length > rangesLeft || extra > nodesLeft) { stopped = true; return null; }
    charsLeft -= code.length;
    rangesLeft -= ranges.length;
    nodesLeft -= extra;
    return { len: code.length, ranges };
  });
  return { classes, blocks };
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

/**
 * Builds one HTML block the way DOMPurify's DOMParser will on the page (a whole document from that string, scripting
 * off), stopping as soon as it creates a 2,001st element, gives an element (`<body>`/`<html>` attribute merging included)
 * a 65th attribute, or runs past `timeLeft`. Previewable only if it finished with no element deeper than 64.
 */
function clearOne(html: string, timeLeft: number, now: () => number): { ok: boolean; spent: number } {
  const start = now();
  let elements = 0;
  const treeAdapter: TreeAdapter<P5> = {
    ...defaultTreeAdapter,
    createElement(tagName, namespaceURI, attrs) {
      if (++elements > HTML_MAX_ELEMENTS || attrs.length > HTML_MAX_ATTRS) throw new TooComplex();
      return defaultTreeAdapter.createElement(tagName, namespaceURI, attrs);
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
  return { ok: ok && spent <= timeLeft, spent };
}

/**
 * R103: for each raw HTML block, in document order (htmlBlocksOf), whether the page may preview it: parse5 (the HTML
 * standard's tree builder) built it with at most 2,000 elements, 64 levels and 64 attributes on every element, and the
 * document's parse5 time so far is within 300 ms. Blocks after the time budget are not cleared.
 */
export function htmlClearance(doc: PmNode, now: () => number = () => performance.now()): boolean[] {
  let used = 0;
  return htmlBlocksOf(doc).map((node) => {
    if (used >= HTML_WORKER_BUDGET_MS) return false;
    const { ok, spent } = clearOne(String(node.attrs.value), HTML_WORKER_BUDGET_MS - used, now);
    used += spent;
    return ok;
  });
}

/**
 * R105: true when the Source view's own EditorState for this text (sourceState, the same lines and parser the view will
 * have) finishes its whole syntax tree within 150 ms.
 */
export function sourceSyntaxCleared(text: string, now: () => number = () => performance.now()): boolean {
  const t0 = now();
  const state = sourceState(analyzeSource(text), { syntax: true });
  const tree = ensureSyntaxTree(state, state.doc.length, SOURCE_SYNTAX_BUDGET_MS);
  return tree !== null && now() - t0 <= SOURCE_SYNTAX_BUDGET_MS;
}
