// What the main thread and the parse Worker agree on (R96, R104, R109, R111, R112). No imports: the Worker bundle stays
// small, and both sides validate every message against these shapes; anything else is ignored.
//
//   worker → { type: 'ready' }                       once its parser is built (the page may have sent the text already)
//   page   → { text }
//   worker → { type: 'parsed', ok: false }           the parser threw, or would have dropped content (R98, R106, R113)
//   worker → { type: 'parsed', ok: true, weight, depth, doc, map }
//                                                    weight = the DOM elements and text nodes the page will draw (R111);
//                                                    depth = how deeply the document nests; doc = the ProseMirror document
//                                                    as JSON and map = its source map (R109), both null when the weight or
//                                                    depth is over the limit (and then nothing follows)
//   worker → { type: 'source', syntax, length, hash }  then one answer per category, cheapest first (R112): whether the
//   worker → { type: 'html', cleared, weight }           Source view may use Markdown syntax, for the string of `length`
//   worker → { type: 'highlight', plan, weight }         and FNV-1a `hash` it parsed; which raw HTML blocks may be
//                                                        previewed; the code highlighting plan. `weight` = what each adds.
//
// Timers on the page: load 15,000 ms until 'ready'; parse 2,000 ms from 'ready' until 'parsed'; answers 2,000 ms from
// 'parsed'. A category that has not arrived by then takes its conservative default: no highlighting, no previews, plain
// Source view. An answer whose payload is malformed takes that default too.

export const MAX_DOC_BYTES = 1_048_576;
export const LOAD_TIMEOUT_MS = 15_000;
export const PARSE_TIMEOUT_MS = 2000;
export const EXTRAS_TIMEOUT_MS = 2000;

/**
 * R111: a document whose drawing would take more than this many DOM elements and text nodes (each node view counted as
 * what it really draws, highlight spans and previews included) is "too complicated". So is one nested deeper than 100.
 */
export const DRAW_BUDGET = 50_000;
export const MAX_DOC_DEPTH = 100;

/** Highlighting limits: per block (length, longest line) and per document, in characters; and ranges per document (R101). */
export const HIGHLIGHT_BLOCK_CHARS = 20_000;
export const HIGHLIGHT_LINE_CHARS = 1_000;
export const HIGHLIGHT_DOC_CHARS = 200_000;
export const HIGHLIGHT_MAX_RANGES = 30_000;
/** R112: the Worker stops highlighting this long before the page's answers timer would run out. */
export const HIGHLIGHT_MARGIN_MS = 300;
/** R105/R112: the Source view gets Markdown syntax only if the Worker finished the same text's syntax tree within this. */
export const SOURCE_SYNTAX_BUDGET_MS = 150;

/**
 * R103/R110: a raw HTML block is previewable only if it is at most 20,000 characters, names none of the select family,
 * and parse5 builds it with at most 2,000 nodes (elements, text and comments), 64 levels and 64 attributes on every
 * element, within the document's 300 ms.
 */
export const HTML_BLOCK_CHARS = 20_000;
export const HTML_MAX_NODES = 2000;
export const HTML_MAX_DEPTH = 64;
export const HTML_MAX_ATTRS = 64;
export const HTML_WORKER_BUDGET_MS = 300;
/** R103/R110: the page stops previewing once it has spent this long sanitizing, copying and appending one document's previews. */
export const HTML_SANITIZE_BUDGET_MS = 300;

/**
 * Highlighting for the document's code blocks, in document order: per block either null (shown plain) or its text length
 * and ranges `[from, to, classIndex]` over its text, sorted and not overlapping. `classes` are highlight.js class names.
 */
export type HighlightPlan = {
  classes: string[];
  blocks: Array<{ len: number; ranges: Array<[number, number, number]> } | null>;
};

/** A ProseMirror document as `Node.toJSON()` writes it (R109). Attribute values are plain values only. */
export type DocAttrs = Record<string, string | number | boolean | null>;
export type DocJson = { type: string; attrs?: DocAttrs; content?: DocJson[]; marks?: Array<{ type: string; attrs?: DocAttrs }>; text?: string };
/** The source map's blocks, as the Worker built them on the same document (see sourcemap.ts). */
export type MapBlock = { from: number; to: number; startLine: number; endLine: number; pmPos: number; pmSize: number; children?: MapBlock[] };
export type DocMap = { coarse: boolean; blocks: MapBlock[] };

export type GuardRequest = { text: string };
export type WorkerMessage =
  | { type: 'ready' }
  | { type: 'parsed'; ok: false }
  | { type: 'parsed'; ok: true; weight: number; depth: number; doc: DocJson | null; map: DocMap | null }
  | { type: 'source'; syntax: boolean; length: number; hash: number }
  | { type: 'html'; cleared: boolean[] | null; weight: number }
  | { type: 'highlight'; plan: HighlightPlan | null; weight: number };

export const HLJS_CLASS = /^hljs-[a-z0-9_-]{1,40}$/;
const MAX_CLASSES = 512;

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isIndex = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const own = (o: Record<string, unknown>, k: string): unknown => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
/** True when offset `i` of `s` falls between the two halves of a surrogate pair. */
export const splitsPair = (s: string, i: number): boolean => i > 0 && i < s.length && isHigh(s.charCodeAt(i - 1)) && isLow(s.charCodeAt(i));

/** FNV-1a, 32 bits, over UTF-16 code units (R112: the Source view's text, as both sides built it). Linear. */
export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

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

const NODE_KEYS = new Set(['type', 'attrs', 'content', 'marks', 'text']);
const MARK_KEYS = new Set(['type', 'attrs']);
const isName = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 64;

function isAttrs(x: unknown): boolean {
  if (x === undefined) return true;
  if (!isRecord(x)) return false;
  for (const k of Object.keys(x)) {
    const v = x[k];
    if (v !== null && typeof v !== 'string' && typeof v !== 'boolean' && !(typeof v === 'number' && Number.isFinite(v))) return false;
  }
  return true;
}

function onlyKeys(o: Record<string, unknown>, allowed: Set<string>): boolean {
  for (const k of Object.keys(o)) if (!allowed.has(k)) return false;
  return true;
}

/**
 * R109: true when `x` has the shape of a ProseMirror document's JSON: a 'doc' node; every node a type name with plain
 * attribute values, a list of content, a list of marks (each a type name with plain attribute values) and text only as a
 * string; at most `DRAW_BUDGET` nodes and `MAX_DOC_DEPTH` levels below the document. Iterative and linear. The schema
 * then decides what the names and values may be (Node.fromJSON and doc.check() on the page).
 */
export function checkDocJson(x: unknown): x is DocJson {
  if (!isRecord(x) || own(x, 'type') !== 'doc') return false;
  const stack: Array<[unknown, number]> = [[x, 0]];
  let nodes = 0;
  while (stack.length > 0) {
    const [n, depth] = stack.pop()!;
    if (!isRecord(n) || !onlyKeys(n, NODE_KEYS) || !isName(own(n, 'type')) || !isAttrs(own(n, 'attrs'))) return false;
    if (++nodes > DRAW_BUDGET || depth > MAX_DOC_DEPTH) return false;
    const text = own(n, 'text');
    if (text !== undefined && typeof text !== 'string') return false;
    const marks = own(n, 'marks');
    if (marks !== undefined) {
      if (!Array.isArray(marks)) return false;
      for (const m of marks) if (!isRecord(m) || !onlyKeys(m, MARK_KEYS) || !isName(own(m, 'type')) || !isAttrs(own(m, 'attrs'))) return false;
    }
    const content = own(n, 'content');
    if (content !== undefined) {
      if (!Array.isArray(content)) return false;
      for (let i = 0; i < content.length; i++) stack.push([content[i], depth + 1]);
    }
  }
  return true;
}

const BLOCK_KEYS = ['from', 'to', 'startLine', 'endLine', 'pmPos', 'pmSize'] as const;

/** R109: true when `x` is a source map's blocks as sourcemap.ts builds them (whole numbers; children nest at most `MAX_DOC_DEPTH`). */
export function checkDocMap(x: unknown): x is DocMap {
  if (!isRecord(x) || typeof own(x, 'coarse') !== 'boolean') return false;
  const blocks = own(x, 'blocks');
  if (!Array.isArray(blocks)) return false;
  const stack: Array<[unknown, number]> = blocks.map((b) => [b, 1]);
  let count = 0;
  while (stack.length > 0) {
    const [b, depth] = stack.pop()!;
    if (!isRecord(b) || ++count > DRAW_BUDGET || depth > MAX_DOC_DEPTH) return false;
    for (const k of BLOCK_KEYS) if (!isIndex(own(b, k))) return false;
    const children = own(b, 'children');
    if (children !== undefined) {
      if (!Array.isArray(children)) return false;
      for (const c of children) stack.push([c, depth + 1]);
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
    if (ok === false) return { type, ok };
    const weight = own(x, 'weight');
    const depth = own(x, 'depth');
    if (ok !== true || !isIndex(weight) || !isIndex(depth)) return null;
    // Over a limit, the Worker sends no document; otherwise a document that is not well formed is a failed parse.
    if (weight > DRAW_BUDGET || depth > MAX_DOC_DEPTH) return { type, ok, weight, depth, doc: null, map: null };
    const doc = own(x, 'doc');
    const map = own(x, 'map');
    if (!checkDocJson(doc) || !checkDocMap(map)) return { type, ok: false };
    return { type, ok, weight, depth, doc, map };
  }
  // A known category always counts as answered; a malformed payload is its conservative default (R104).
  const weight = isIndex(own(x, 'weight')) ? (own(x, 'weight') as number) : 0;
  if (type === 'highlight') {
    const plan = own(x, 'plan');
    return checkHighlightPlan(plan) ? { type, plan, weight } : { type, plan: null, weight: 0 };
  }
  if (type === 'html') {
    const cleared = readCleared(own(x, 'cleared'));
    return { type, cleared, weight: cleared === null ? 0 : weight };
  }
  if (type === 'source') {
    const length = own(x, 'length');
    const hash = own(x, 'hash');
    const usable = own(x, 'syntax') === true && isIndex(length) && isIndex(hash);
    return { type, syntax: usable, length: usable ? length : 0, hash: usable ? hash : 0 };
  }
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
