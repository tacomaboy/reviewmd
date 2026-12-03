// The parse Worker's work (R96), kept apart from the Worker's message plumbing so it can be tested directly. Everything
// here may be slow on hostile text; it only ever runs inside the Worker, where the page's timers can stop it.
import { sourceMarkdown } from './source-language';
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { common, createLowlight } from 'lowlight';
import { codeBlocksOf, languageOf } from './code-blocks';
import { HIGHLIGHT_BLOCK_CHARS, HIGHLIGHT_DOC_CHARS, HIGHLIGHT_LINE_CHARS, HLJS_CLASS, SOURCE_SYNTAX_BUDGET_MS, type HighlightPlan } from './guard-protocol';
import { analyzeSource, parseMdast } from './source';
import { buildSourceMap } from './sourcemap';

const lowlight = createLowlight(common);

/** Runs the editor's own pipeline (text, syntax tree, document, source map). ok: false if anything throws, including a dropped node (R98). */
export function parseChecked(parse: (markdown: string) => PmNode, text: string): { ok: true; doc: PmNode; text: string } | { ok: false } {
  try {
    const info = analyzeSource(text);
    const root = parseMdast(info.text);
    const doc = parse(info.text);
    buildSourceMap(info, root, doc);
    return { ok: true, doc, text: info.text };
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

/**
 * Highlighting for every code block, in document order. A block is highlighted only if its language is one the
 * highlighter knows, it is at most 20,000 characters and no line is over 1,000; once 200,000 characters have been
 * highlighted, the rest of the document is left plain. Each run of text takes its innermost hljs-* class.
 */
export function buildHighlightPlan(doc: PmNode): HighlightPlan {
  const classes: string[] = [];
  const index = new Map<string, number>();
  const classIndex = (c: string) => {
    let i = index.get(c);
    if (i === undefined) { i = classes.length; classes.push(c); index.set(c, i); }
    return i;
  };
  let left = HIGHLIGHT_DOC_CHARS;
  let stopped = false;
  const blocks = codeBlocksOf(doc).map(({ node }): HighlightPlan['blocks'][number] => {
    if (stopped) return null;
    const code = node.textContent;
    const lang = languageOf(node.attrs.language);
    if (lang === null || !lowlight.registered(lang)) return null;
    if (code.length > HIGHLIGHT_BLOCK_CHARS || hasLongLine(code, HIGHLIGHT_LINE_CHARS)) return null;
    if (code.length > left) { stopped = true; return null; }
    left -= code.length;
    let tree: Hast;
    try { tree = lowlight.highlight(lang, code) as unknown as Hast; } catch { return null; }
    const ranges: Array<[number, number, number]> = [];
    let at = 0;
    const walk = (n: Hast, cls: number | null) => {
      if (n.type === 'text') {
        const len = (n.value ?? '').length;
        if (cls !== null && len > 0) {
          const last = ranges[ranges.length - 1];
          if (last && last[1] === at && last[2] === cls) last[1] = at + len;
          else ranges.push([at, at + len, cls]);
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
    return at === code.length ? { len: code.length, ranges } : null;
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
