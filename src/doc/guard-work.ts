// The parse Worker's work (R96), kept apart from the Worker's message plumbing so it can be tested directly. Everything
// here may be slow on hostile text; it only ever runs inside the Worker, where the page's timers can stop it.
import { sourceMarkdown } from './source-language';
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { common, createLowlight } from 'lowlight';
import { codeBlocksOf, languageOf } from './code-blocks';
import {
  HIGHLIGHT_BLOCK_CHARS, HIGHLIGHT_DOC_CHARS, HIGHLIGHT_LINE_CHARS, HIGHLIGHT_MAX_RANGES, HLJS_CLASS, NODE_BUDGET, SOURCE_SYNTAX_BUDGET_MS, splitsPair, type HighlightPlan,
} from './guard-protocol';
import { analyzeSource, parseMdast } from './source';
import { buildSourceMap } from './sourcemap';

const lowlight = createLowlight(common);

/** Every node the page will draw for this document, text nodes included (R102). Linear. */
export function countNodes(doc: PmNode): number {
  let n = 1;
  doc.descendants(() => { n++; });
  return n;
}

/**
 * Runs the editor's own pipeline (text, syntax tree, document, source map). ok: false if anything throws, including a
 * dropped node (R98). `nodes` is what the page would have to draw (R102).
 */
export function parseChecked(parse: (markdown: string) => PmNode, text: string): { ok: true; doc: PmNode; text: string; nodes: number } | { ok: false } {
  try {
    const info = analyzeSource(text);
    const root = parseMdast(info.text);
    const doc = parse(info.text);
    buildSourceMap(info, root, doc);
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

/** True when the Source view's own Markdown parser finishes on this text within 500 ms (R96, sweep S14). */
export function sourceSyntaxCleared(text: string, now: () => number = () => performance.now()): boolean {
  const t0 = now();
  sourceMarkdown().language.parser.parse(text);
  return now() - t0 <= SOURCE_SYNTAX_BUDGET_MS;
}

/** The second answer: highlighting, then whether the Source view may use Markdown syntax. */
export function extrasFor(doc: PmNode, text: string, now?: () => number): { highlight: HighlightPlan | null; sourceSyntax: boolean } {
  let highlight: HighlightPlan | null;
  try { highlight = buildHighlightPlan(doc); } catch { highlight = null; }
  let sourceSyntax: boolean;
  try { sourceSyntax = sourceSyntaxCleared(text, now); } catch { sourceSyntax = false; }
  return { highlight, sourceSyntax };
}
