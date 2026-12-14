// What the main thread and the parse Worker agree on (R96, R104, R109, R111, R112, R116, R121, R122). No imports: the
// Worker bundle stays small, and both sides validate every message against these shapes; anything else is ignored.
//
//   worker → { type: 'ready' }                       once its parser is built (the page may have sent the text already)
//   page   → { text, seed }                          seed: a random 32-bit number that keys the Source hash (R121)
//   worker → { type: 'parsed', ok: false }           the parser threw, would have dropped content (R98, R106, R113), or
//                                                    the document could not be posted (R116)
//   worker → { type: 'parsed', ok: true, weight, depth, chars, doc, map }
//                                                    weight = the DOM elements and text nodes the page will draw (R111);
//                                                    depth = how deep that DOM goes (R120); chars = the characters of
//                                                    string attribute values in the document (R116); doc = the
//                                                    ProseMirror document as JSON and map = its source map (R109), both
//                                                    null when any of the three is over its limit (and then nothing follows)
//   worker → { type: 'html', cleared, weight }           then one answer per category, each posted as soon as it is done
//   worker → { type: 'source', syntax, length, hash }    (R121): which raw HTML blocks may be previewed (hard-bounded, so
//   worker → { type: 'highlight', plan, weight, more }   first); whether the Source view may use Markdown syntax, for the
//                                                        string of `length` and seeded FNV-1a `hash` it checked; and the
//                                                        code highlighting plan so far, repeated as blocks finish, the
//                                                        last one with more: false. `weight` = what each adds.
//
// Timers on the page: load 15,000 ms until 'ready'; parse 2,000 ms + 2 ms per KiB of the file from 'ready' until 'parsed'
// (R122), plus time per KiB for each line that starts a container, up to 20 s (F-51); answers 2,000 ms from 'parsed'.
// A category that has not arrived by then takes its conservative default (no previews, plain Source view; highlighting
// keeps the blocks that did arrive). A malformed payload takes that default too.

export const MAX_DOC_BYTES = 1_048_576;
export const LOAD_TIMEOUT_MS = 15_000;
/** R122: the parse limit for a file of 0 bytes; each KiB of the file adds PARSE_TIMEOUT_PER_KIB_MS. */
export const PARSE_TIMEOUT_MS = 2000;
export const PARSE_TIMEOUT_PER_KIB_MS = 2;
/**
 * F-51: micromark's parse costs about one more pass over the document for every container (list, block quote, footnote
 * definition) it closes: each restart of its flow moves every later event once (recorded for the upstream report with
 * linear-text.ts's notes). Measured on the development machine, 0.6-6 µs per closed container per KiB, depending on how
 * many tokens a KiB holds (4,500 two-item lists between paragraphs, 120 KiB: 2,505 ms in the review, against a 2,240 ms
 * timer). So each line that starts a container (containerLines) adds this much per KiB of the file: twice the densest
 * measured, and the lines counted are more than the containers closed.
 */
export const PARSE_TIMEOUT_PER_CONTAINER_KIB_MS = 0.012;
/**
 * F-51: the parse timer never runs past this. 8,000 lists between paragraphs (984 KiB, 48,001 drawn nodes) took 5.5 s
 * on the development machine, and 9.4 s with paragraphs dense with tokens.
 */
export const PARSE_TIMEOUT_MAX_MS = 20_000;
/**
 * R122: how long the Worker may take to parse a file of `bytes` bytes: 2,000 ms plus 2 ms per KiB (4,048 ms at 1 MiB).
 * The parse runs off the main thread, so a longer limit costs only waiting; a fixed one refused large ordinary files at
 * random. F-51: plus PARSE_TIMEOUT_PER_CONTAINER_KIB_MS per KiB for each of the file's `containers` lines
 * (containerLines), up to PARSE_TIMEOUT_MAX_MS in all.
 */
export const parseTimeoutMs = (bytes: number, containers = 0): number => {
  const kib = Math.max(0, bytes) / 1024;
  return Math.min(PARSE_TIMEOUT_MAX_MS, PARSE_TIMEOUT_MS + Math.ceil(kib * PARSE_TIMEOUT_PER_KIB_MS + Math.max(0, containers) * kib * PARSE_TIMEOUT_PER_CONTAINER_KIB_MS));
};

/**
 * F-51: how many lines of `text` start a container once their indentation is skipped: `>`, a bullet (`-`, `*`, `+`)
 * or an ordered marker (one to nine digits, then `.` or `)`) followed by a space, a tab or the line's end, or `[^`.
 * Wider than Markdown on purpose (an indented code line or a marker a paragraph absorbs counts too): counting more only
 * gives a slow parse longer. Lines end at \n, \r\n or \r, as Markdown's do. One pass, on the page, before the parse.
 */
export function containerLines(text: string): number {
  const n = text.length;
  const endsMarker = (j: number) => {
    const c = text.charCodeAt(j);
    return j >= n || c === 32 || c === 9 || c === 10 || c === 13;
  };
  let count = 0;
  let i = 0;
  while (i < n) {
    while (i < n && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i++;
    const c = text.charCodeAt(i);
    if (c === 62 /* > */) count++;
    else if ((c === 45 /* - */ || c === 42 /* * */ || c === 43 /* + */) && endsMarker(i + 1)) count++;
    else if (c === 91 /* [ */ && text.charCodeAt(i + 1) === 94 /* ^ */) count++;
    else if (c >= 48 && c <= 57) {
      let j = i;
      while (j < n && j - i < 10 && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57) j++;
      const d = text.charCodeAt(j);
      if (j - i <= 9 && (d === 46 /* . */ || d === 41 /* ) */) && endsMarker(j + 1)) count++;
    }
    // On to the next line.
    while (i < n) {
      const d = text.charCodeAt(i++);
      if (d === 10) break;
      if (d === 13) {
        if (text.charCodeAt(i) === 10) i++;
        break;
      }
    }
  }
  return count;
}
export const EXTRAS_TIMEOUT_MS = 2000;

/**
 * R111: a document whose drawing would take more than this many DOM elements and text nodes (each node view counted as
 * what it really draws, highlight spans and previews included) is not drawn. F-52: the notice says it is too long to show.
 */
export const DRAW_BUDGET = 50_000;
/** Per document, before the reader has to ask for another diagram. Shared by the renderer and the draw budget. */
export const MAX_AUTO_DIAGRAMS = 50;
/**
 * R120: so is one whose drawn DOM goes more than this many levels below the editor's root (weights.ts counts the levels
 * each node view draws). Measured in Playwright's chrome-headless-shell, the e2e browser, inside the built app's
 * document view (nine ancestors above the editor's root): nested quotes, lists, dl/dd and plain divs all render 170
 * levels deep, and the tab crashes at 176 (lists) to 180 (the others). 80 leaves a 2x margin.
 */
export const MAX_DOC_DEPTH = 80;
/** R116: the most characters of string attribute values (addresses, titles, alt text, sources) a sent document may hold. */
export const MAX_ATTR_CHARS = 4 * 1024 * 1024;
/** R116: the most marks one node may carry: the number of mark types the schema has (renderer/attach-once.test.ts). */
export const MAX_NODE_MARKS = 6;

/** Highlighting limits: per block (length, longest line) and per document, in characters; and ranges per document (R101). */
export const HIGHLIGHT_BLOCK_CHARS = 20_000;
export const HIGHLIGHT_LINE_CHARS = 1_000;
export const HIGHLIGHT_DOC_CHARS = 200_000;
export const HIGHLIGHT_MAX_RANGES = 30_000;
/** R112: the Worker stops highlighting this long before the page's answers timer would run out. */
export const HIGHLIGHT_MARGIN_MS = 300;
/**
 * R121: lowlight's cost on hostile text grows with the square of a block's length, at a rate that depends on the grammar.
 * A block is started only if this estimate of its worst case, length² × its grammar's milliseconds per character², still
 * fits before the deadline. R127: measured in Node for every grammar the highlighter knows, on the worst of about
 * 7,300 repeated units (every one, two and three character string over 19 letters, digits and punctuation marks,
 * and some words), found at 3,000 characters and timed at 19,990 in lines of at most 990: Arduino and C take 0.82 s
 * (2.1e-6 per character²), ini (toml is its other name) 0.71 s on `.0true` (1.8e-6; 1.45 s, 3.6e-6, was measured for
 * it on another run), C++ 0.66 s and C# 0.63 s; of the rest the slowest are shell at 86 ms (2.1e-7), Java at 80 ms
 * and JavaScript at 70 ms, and every other grammar is under 40 ms (1e-7). Prose alone had put ini at 70 ms. The slow
 * five are estimated at 4e-6, the rest at 5e-7 (more than twice the worst found). An estimate that turns out low
 * lets a block run past the deadline by the difference, not by a fixed margin: the page then keeps the blocks posted
 * before its timer, and the blocks after the slow one stay plain.
 */
export const HIGHLIGHT_SLOW_GRAMMARS: readonly string[] = ['arduino', 'ino', 'c', 'h', 'cpp', 'cc', 'c++', 'h++', 'hpp', 'hh', 'hxx', 'cxx', 'csharp', 'cs', 'c#', 'ini', 'toml'];
export const HIGHLIGHT_WORST_MS_PER_CHAR2 = 4e-6;
export const HIGHLIGHT_USUAL_MS_PER_CHAR2 = 5e-7;
/** R121: the plan so far is posted again once this long has passed since the last post, so finished blocks survive a slow one. */
export const HIGHLIGHT_POST_EVERY_MS = 50;
/** R105/R112: the Source view gets Markdown syntax only if the Worker finished the same text's syntax tree within this. */
export const SOURCE_SYNTAX_BUDGET_MS = 150;
/**
 * R121: the Source view's Markdown parser reads one paragraph's inline syntax in a single step that cannot be stopped,
 * at a cost that grows with the square of its length. When a run of lines with no empty line between them is over
 * this many characters (F-50: and too long or too dense for SOURCE_SYNTAX_RUN_MAX and SOURCE_SYNTAX_RUN_WORK below),
 * the Worker answers "plain" without building the Markdown state at all. Measured in Node (the same engine as the
 * Worker) on the worst known text, `[](` repeated in one paragraph: 4,000 characters take
 * 14 ms, 8,000 take 50 ms, 16,000 take 195 ms and 32,000 take 756 ms. 8,000 leaves a 3x margin under the 150 ms budget;
 * between paragraphs the parser can be stopped, so many such paragraphs cost one budget plus at most one more step
 * (a run of empty lines under open list levels is one step too: SOURCE_NESTING_WORK below bounds that).
 */
export const SOURCE_SYNTAX_RUN_CHARS = 8000;
/**
 * F-50: a run over SOURCE_SYNTAX_RUN_CHARS may still keep its syntax when few of its characters can start inline syntax.
 * Every step of the parser that grows with the square of a paragraph's length is one of these characters (`[ ] ! < \ &
 * * _` and the backtick, and a space after a space) scanning at most the rest of the paragraph, so a run's cost is at
 * most about b x (those characters) x (its length), plus a linear part. Measured in Node over the worst known shapes
 * (`[](` on one line, a run of spaces, `[](x (` titles left open, `*` and `_` left open, `<!A`, `<a`, backticks):
 * b is at most 1.7 ns, and a plain 32,000-character run costs about 5 ms. A run keeps its syntax when it is at most
 * SOURCE_SYNTAX_RUN_MAX long and that product is at most SOURCE_SYNTAX_RUN_WORK: about 41 ms at worst, under the
 * 57-64 ms the 8,000-character limit already admits for `[](`, and under half the 150 ms budget. An 80-row table of
 * links and code spans (about 9,000 characters, 400 such characters) is 3.6 million.
 */
export const SOURCE_SYNTAX_RUN_MAX = 32_000;
export const SOURCE_SYNTAX_RUN_WORK = 21_000_000;
/**
 * R127: the same parser reads a run of empty lines in one step that cannot be stopped either, and checks every open
 * list level on each of them. The Worker adds up, over the lines, the list and quote levels that can be open on each
 * (nestingWork in guard-work.ts) and answers "plain" above this. Measured in Node: `- ` nested 100 deep before 60,000
 * empty lines (a sum of 6,000,000) takes 151 ms, 300 deep 434 ms, 1,000 deep before 20,000 lines 488 ms, and the same
 * depths reached by indentation about half that: about 25 ms per million. 2,000,000 is about 50 ms, a third of the
 * 150 ms budget. Ordinary files are far below it: a 20,000-line list nested eight deep adds up to 160,000.
 */
export const SOURCE_NESTING_WORK = 2_000_000;
/**
 * R126: the Source view draws one element per syntax token on every line near the screen, and CodeMirror does not wrap
 * lines, so a few lines can hold hundreds of thousands of tokens. The Worker counts, for every line, the syntax tree
 * nodes that cover it (each token CodeMirror draws on a line belongs to one of them), and answers "plain" when any run
 * of SOURCE_WINDOW_LINES consecutive lines holds more than SOURCE_WINDOW_TOKENS. The window is what a tall screen can
 * make CodeMirror draw at once: the lines on screen and those within 1,000 px above and below, 19.6 px each, so a
 * 2,160 px tall window draws at most (2,160 + 2,000) / 19.6 = 212 lines (122 were drawn at the top of a file).
 *
 * The cap, measured in the e2e browser on a 2,160 px tall window with the costliest shape found (`[](b)` links: six
 * nodes draw five elements; emphasis, code spans, entities and HTML tags cost less per node): the first Source view
 * took 279 ms for 48,922 drawn elements, 596–624 ms for 97,000 and 1,256 ms for 195,000 (about 6 ms per 1,000), and
 * coming back to a view that was put away about 40% of that. 50,000 nodes draw at most 41,700 elements: about 270 ms
 * on that machine, under the 500 ms R126 asks for (itself a third of the 1,500 ms bar). Ordinary Markdown holds 4–25
 * nodes a line (1,000–6,000 per window; the densest corpus file is far below a quarter of the cap).
 */
export const SOURCE_WINDOW_LINES = 250;
export const SOURCE_WINDOW_TOKENS = 50_000;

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
/**
 * R292: the grid slots (rows times columns) the tables of one document's previews may ask the browser to build. Firefox
 * makes a cell-map entry for every slot a cell spans and WebKit a grid of rows times columns, both with rowspan as
 * written (up to 65,534) even past the last row. This is the widest colspan table the e2e previews (1,175 cells spanning
 * 1,000 columns in one row, about all one 20,000-character block holds), with a little room; an ordinary table uses a
 * few thousand.
 */
export const HTML_TABLE_SLOTS = 1_200_000;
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
export type QuoteRun = { pos: number; from: number; length: number };
export type DocMap = { coarse: boolean; blocks: MapBlock[]; quoteRuns?: QuoteRun[] };

export type GuardRequest = { text: string; seed: number };
export type WorkerMessage =
  | { type: 'ready' }
  | { type: 'parsed'; ok: false }
  | { type: 'parsed'; ok: true; weight: number; depth: number; chars: number; doc: DocJson | null; map: DocMap | null }
  | { type: 'source'; syntax: boolean; length: number; hash: number }
  | { type: 'html'; cleared: boolean[] | null; weight: number }
  | { type: 'highlight'; plan: HighlightPlan | null; weight: number; more: boolean };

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
 * FNV-1a, 32 bits, over UTF-16 code units (R112: the Source view's text, as both sides built it), keyed by `seed`
 * (R121): the page picks the seed at random for each file, so two texts that collide cannot be prepared ahead. Linear.
 */
export function fnv1a(s: string, seed = 0): number {
  // The seed replaces the starting state (with seed 0 this is plain FNV-1a).
  let h = (0x811c9dc5 ^ seed) >>> 0;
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
 * string; at most `DRAW_BUDGET` nodes and `MAX_DOC_DEPTH` levels below the document. R116: a content list is measured
 * against the node budget before any of it is walked; a node carries at most `MAX_NODE_MARKS` marks; and the string
 * attribute values of the whole document add up to at most `MAX_ATTR_CHARS` characters. Iterative and linear. The schema
 * then decides what the names and values may be (Node.fromJSON and doc.check() on the page).
 */
export function checkDocJson(x: unknown): x is DocJson {
  if (!isRecord(x) || own(x, 'type') !== 'doc') return false;
  const stack: Array<[unknown, number]> = [[x, 0]];
  let nodes = 0;
  let queued = 1;
  let chars = 0;
  const attrChars = (attrs: unknown): boolean => {
    if (!isAttrs(attrs)) return false;
    if (attrs !== undefined) for (const v of Object.values(attrs as Record<string, unknown>)) if (typeof v === 'string') chars += v.length;
    return chars <= MAX_ATTR_CHARS;
  };
  while (stack.length > 0) {
    const [n, depth] = stack.pop()!;
    if (!isRecord(n) || !onlyKeys(n, NODE_KEYS) || !isName(own(n, 'type')) || !attrChars(own(n, 'attrs'))) return false;
    if (++nodes > DRAW_BUDGET || depth > MAX_DOC_DEPTH) return false;
    const text = own(n, 'text');
    if (text !== undefined && typeof text !== 'string') return false;
    const marks = own(n, 'marks');
    if (marks !== undefined) {
      if (!Array.isArray(marks) || marks.length > MAX_NODE_MARKS) return false;
      for (const m of marks) if (!isRecord(m) || !onlyKeys(m, MARK_KEYS) || !isName(own(m, 'type')) || !attrChars(own(m, 'attrs'))) return false;
    }
    const content = own(n, 'content');
    if (content !== undefined) {
      if (!Array.isArray(content)) return false;
      // R116: measured before it is walked, so a list of millions of entries costs nothing.
      queued += content.length;
      if (queued > DRAW_BUDGET) return false;
      for (let i = 0; i < content.length; i++) stack.push([content[i], depth + 1]);
    }
  }
  return true;
}

const BLOCK_KEYS = ['from', 'to', 'startLine', 'endLine', 'pmPos', 'pmSize'] as const;

/**
 * R109: true when `x` is a source map's blocks as sourcemap.ts builds them (whole numbers; children nest at most
 * `MAX_DOC_DEPTH`; at most `DRAW_BUDGET` blocks in all). R128: as in checkDocJson, a list is measured against the budget
 * before any of it is walked, so a list of millions of entries is refused without being read.
 */
export function checkDocMap(x: unknown): x is DocMap {
  if (!isRecord(x) || typeof own(x, 'coarse') !== 'boolean') return false;
  const blocks = own(x, 'blocks');
  if (!Array.isArray(blocks)) return false;
  const runs = own(x, 'quoteRuns');
  if (runs !== undefined) {
    if (!Array.isArray(runs) || runs.length > MAX_DOC_BYTES) return false;
    let end = 0;
    for (const run of runs) {
      if (!isRecord(run)) return false;
      const { pos, from, length } = run;
      if (!isIndex(pos) || !isIndex(from) || !isIndex(length) || pos < end || length === 0 || from + length > MAX_DOC_BYTES) return false;
      end = pos + length;
    }
  }
  let queued = blocks.length;
  if (queued > DRAW_BUDGET) return false;
  const stack: Array<[unknown, number]> = [];
  for (let i = 0; i < blocks.length; i++) stack.push([blocks[i], 1]);
  while (stack.length > 0) {
    const [b, depth] = stack.pop()!;
    if (!isRecord(b) || depth > MAX_DOC_DEPTH) return false;
    for (const k of BLOCK_KEYS) if (!isIndex(own(b, k))) return false;
    const children = own(b, 'children');
    if (children !== undefined) {
      if (!Array.isArray(children)) return false;
      queued += children.length;
      if (queued > DRAW_BUDGET) return false;
      for (let i = 0; i < children.length; i++) stack.push([children[i], depth + 1]);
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
    const chars = own(x, 'chars');
    if (ok !== true || !isIndex(weight) || !isIndex(depth) || !isIndex(chars)) return null;
    // Over a limit, the Worker sends no document; otherwise a document that is not well formed is a failed parse.
    if (weight > DRAW_BUDGET || depth > MAX_DOC_DEPTH || chars > MAX_ATTR_CHARS) return { type, ok, weight, depth, chars, doc: null, map: null };
    const doc = own(x, 'doc');
    const map = own(x, 'map');
    if (!checkDocJson(doc) || !checkDocMap(map)) return { type, ok: false };
    return { type, ok, weight, depth, chars, doc, map };
  }
  // A known category always counts as answered; a malformed payload is its conservative default (R104).
  const weight = isIndex(own(x, 'weight')) ? (own(x, 'weight') as number) : 0;
  if (type === 'highlight') {
    const plan = own(x, 'plan');
    // R121: the plan so far; `more` only when the Worker says so in so many words (anything else ends the category).
    const more = own(x, 'more') === true;
    return checkHighlightPlan(plan) ? { type, plan, weight, more } : { type, plan: null, weight: 0, more };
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
