// What the main thread and the parse Worker agree on (R96). No imports: the Worker bundle stays small, and both sides
// validate every message against these shapes; anything else is ignored.
//
//   worker → { type: 'ready' }                    once its parser is built (the page may have sent the text already)
//   page   → { text }
//   worker → { type: 'parsed', ok }               ok: false = the parser threw, or would have dropped content (R98)
//   worker → { type: 'extras', highlight, sourceSyntax }
//
// Timers on the page: load 15,000 ms until 'ready'; parse 2,000 ms from 'ready' until 'parsed'; extras 2,000 ms from 'parsed'.

export const MAX_DOC_BYTES = 1_048_576;
export const LOAD_TIMEOUT_MS = 15_000;
export const PARSE_TIMEOUT_MS = 2000;
export const EXTRAS_TIMEOUT_MS = 2000;

/** Highlighting limits: per block (length, longest line) and per document, in characters. */
export const HIGHLIGHT_BLOCK_CHARS = 20_000;
export const HIGHLIGHT_LINE_CHARS = 1_000;
export const HIGHLIGHT_DOC_CHARS = 200_000;
/** The Source view gets Markdown syntax only if the Worker's run of the same parser took at most this long. */
export const SOURCE_SYNTAX_BUDGET_MS = 500;

/**
 * Highlighting for the document's code blocks, in document order: per block either null (shown plain) or its text length
 * and ranges `[from, to, classIndex]` over its text, sorted and not overlapping. `classes` are highlight.js class names.
 */
export type HighlightPlan = {
  classes: string[];
  blocks: Array<{ len: number; ranges: Array<[number, number, number]> } | null>;
};

export type GuardRequest = { text: string };
export type WorkerMessage =
  | { type: 'ready' }
  | { type: 'parsed'; ok: boolean }
  | { type: 'extras'; highlight: HighlightPlan | null; sourceSyntax: boolean };

export const HLJS_CLASS = /^hljs-[a-z0-9_-]{1,40}$/;
const MAX_CLASSES = 512;

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isIndex = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const own = (o: Record<string, unknown>, k: string): unknown => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

/**
 * True when `x` is a well-formed plan: hljs-* class names only, ranges in bounds, sorted, non-overlapping, class indexes
 * that exist. With `lens` (the code blocks' text lengths in the page's own document) it must also fit that document
 * exactly: same number of blocks, same lengths. Linear in the size of the plan.
 */
export function checkHighlightPlan(x: unknown, lens?: readonly number[]): x is HighlightPlan {
  if (!isRecord(x)) return false;
  const classes = own(x, 'classes');
  const blocks = own(x, 'blocks');
  if (!Array.isArray(classes) || !Array.isArray(blocks) || classes.length > MAX_CLASSES) return false;
  for (const c of classes) if (typeof c !== 'string' || !HLJS_CLASS.test(c)) return false;
  if (lens !== undefined && blocks.length !== lens.length) return false;
  for (let i = 0; i < blocks.length; i++) {
    const b: unknown = blocks[i];
    if (b === null) continue;
    if (!isRecord(b)) return false;
    const len = own(b, 'len');
    const ranges = own(b, 'ranges');
    if (!isIndex(len) || !Array.isArray(ranges) || (lens !== undefined && len !== lens[i])) return false;
    let at = 0;
    for (const r of ranges) {
      if (!Array.isArray(r) || r.length !== 3) return false;
      const [from, to, c] = r as unknown[];
      if (!isIndex(from) || !isIndex(to) || !isIndex(c) || from < at || to <= from || to > len || c >= classes.length) return false;
      at = to;
    }
  }
  return true;
}

/** The message the Worker sent, if it is one of the agreed shapes; otherwise null (and the page ignores it). */
export function readWorkerMessage(x: unknown): WorkerMessage | null {
  if (!isRecord(x)) return null;
  const type = own(x, 'type');
  if (type === 'ready') return { type };
  if (type === 'parsed') {
    const ok = own(x, 'ok');
    return typeof ok === 'boolean' ? { type, ok } : null;
  }
  if (type === 'extras') {
    const highlight = own(x, 'highlight');
    const sourceSyntax = own(x, 'sourceSyntax');
    if (typeof sourceSyntax !== 'boolean') return null;
    if (highlight !== null && !checkHighlightPlan(highlight)) return null;
    return { type, highlight: highlight as HighlightPlan | null, sourceSyntax };
  }
  return null;
}
