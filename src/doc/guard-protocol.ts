// What the main thread and the parse Worker agree on (R96, R104). No imports: the Worker bundle stays small, and both
// sides validate every message against these shapes; anything else is ignored.
//
//   worker → { type: 'ready' }                    once its parser is built (the page may have sent the text already)
//   page   → { text }
//   worker → { type: 'parsed', ok, nodes }        ok: false = the parser threw, or would have dropped content (R98, R106);
//                                                 nodes = how many nodes the page will draw (R102)
//   worker → { type: 'highlight', plan }          then, one answer per category, in this order (R104):
//   worker → { type: 'html', cleared }              the code highlighting plan; which raw HTML blocks may be previewed;
//   worker → { type: 'source', syntax }             whether the Source view may use Markdown syntax
//
// Timers on the page: load 15,000 ms until 'ready'; parse 2,000 ms from 'ready' until 'parsed'; answers 2,000 ms from
// 'parsed'. A category that has not arrived by then takes its conservative default: no highlighting, no previews, plain
// Source view. An answer whose payload is malformed takes that default too.

export const MAX_DOC_BYTES = 1_048_576;
export const LOAD_TIMEOUT_MS = 15_000;
export const PARSE_TIMEOUT_MS = 2000;
export const EXTRAS_TIMEOUT_MS = 2000;

/** R102: a document whose drawing would take more nodes than this (text nodes included) is "too complicated". */
export const NODE_BUDGET = 60_000;

/** Highlighting limits: per block (length, longest line) and per document, in characters; and ranges per document (R101). */
export const HIGHLIGHT_BLOCK_CHARS = 20_000;
export const HIGHLIGHT_LINE_CHARS = 1_000;
export const HIGHLIGHT_DOC_CHARS = 200_000;
export const HIGHLIGHT_MAX_RANGES = 30_000;
/** R105: the Source view gets Markdown syntax only if the Worker finished the same EditorState's syntax tree within this. */
export const SOURCE_SYNTAX_BUDGET_MS = 150;

/** R103: a raw HTML block is previewable only if parse5 builds it within these, and the document within the time budget. */
export const HTML_MAX_ELEMENTS = 2000;
export const HTML_MAX_DEPTH = 64;
export const HTML_MAX_ATTRS = 64;
export const HTML_WORKER_BUDGET_MS = 300;
/** R103: the page stops previewing once it has spent this long sanitizing one document's raw HTML. */
export const HTML_SANITIZE_BUDGET_MS = 300;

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
  | { type: 'parsed'; ok: boolean; nodes: number }
  | { type: 'highlight'; plan: HighlightPlan | null }
  | { type: 'html'; cleared: boolean[] | null }
  | { type: 'source'; syntax: boolean };

export const HLJS_CLASS = /^hljs-[a-z0-9_-]{1,40}$/;
const MAX_CLASSES = 512;

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isIndex = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const own = (o: Record<string, unknown>, k: string): unknown => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
/** True when offset `i` of `s` falls between the two halves of a surrogate pair. */
export const splitsPair = (s: string, i: number): boolean => i > 0 && i < s.length && isHigh(s.charCodeAt(i - 1)) && isLow(s.charCodeAt(i));

/**
 * True when `x` is a well-formed plan within every cap: hljs-* class names only; ranges in bounds, sorted, non-overlapping,
 * with class indexes that exist; no highlighted block over 20,000 characters, at most 200,000 highlighted characters and
 * 30,000 ranges in the document (R101). With `texts` (the code blocks' text in the page's own document) it must also fit
 * that document exactly (same number of blocks, same lengths) and no range boundary may split a surrogate pair. Linear.
 */
export function checkHighlightPlan(x: unknown, texts?: readonly string[]): x is HighlightPlan {
  if (!isRecord(x)) return false;
  const classes = own(x, 'classes');
  const blocks = own(x, 'blocks');
  if (!Array.isArray(classes) || !Array.isArray(blocks) || classes.length > MAX_CLASSES) return false;
  for (const c of classes) if (typeof c !== 'string' || !HLJS_CLASS.test(c)) return false;
  if (texts !== undefined && blocks.length !== texts.length) return false;
  let chars = 0;
  let count = 0;
  for (let i = 0; i < blocks.length; i++) {
    const b: unknown = blocks[i];
    if (b === null) continue;
    if (!isRecord(b)) return false;
    const len = own(b, 'len');
    const ranges = own(b, 'ranges');
    if (!isIndex(len) || !Array.isArray(ranges) || len > HIGHLIGHT_BLOCK_CHARS) return false;
    const text = texts?.[i];
    if (texts !== undefined && len !== text!.length) return false;
    chars += len;
    count += ranges.length;
    if (chars > HIGHLIGHT_DOC_CHARS || count > HIGHLIGHT_MAX_RANGES) return false;
    let at = 0;
    for (const r of ranges) {
      if (!Array.isArray(r) || r.length !== 3) return false;
      const [from, to, c] = r as unknown[];
      if (!isIndex(from) || !isIndex(to) || !isIndex(c) || from < at || to <= from || to > len || c >= classes.length) return false;
      if (text !== undefined && (splitsPair(text, from) || splitsPair(text, to))) return false;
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
    const nodes = own(x, 'nodes');
    return typeof ok === 'boolean' && isIndex(nodes) ? { type, ok, nodes } : null;
  }
  // A known category always counts as answered; a malformed payload is its conservative default (R104).
  if (type === 'highlight') {
    const plan = own(x, 'plan');
    return { type, plan: checkHighlightPlan(plan) ? plan : null };
  }
  if (type === 'html') return { type, cleared: readCleared(own(x, 'cleared')) };
  if (type === 'source') return { type, syntax: own(x, 'syntax') === true };
  return null;
}

function readCleared(x: unknown): boolean[] | null {
  if (!Array.isArray(x)) return null;
  const out: boolean[] = [];
  for (let i = 0; i < x.length; i++) {
    const b: unknown = x[i];
    if (typeof b !== 'boolean') return null;
    out.push(b);
  }
  return out;
}
