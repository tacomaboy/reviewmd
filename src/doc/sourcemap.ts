// Source map: top-level blocks (and the children of lists, block quotes and tables) to source ranges and editor positions.
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import type { AnchorQuote } from '../../shared/metadata';
import { splitsPair, type DocMap, type MapBlock, type QuoteRun } from './guard-protocol';
import { hasLoneCr, lineOfOffset, type MdastRoot, type SourceInfo } from './source';

export type BlockRange = MapBlock;
export type SourceMap = DocMap & { info: SourceInfo };

type MdNode = { type: string; value?: string; lang?: string | null; children?: MdNode[]; position?: { start: { offset?: number }; end: { offset?: number } } };

const QUOTE_WINDOW = 5;

// Which editor node types each mdast type may become. A pair outside this table is never mapped, so a node the editor
// dropped and another it added (same count) cannot produce a silently wrong map.
const COMPATIBLE: Record<string, readonly string[]> = {
  paragraph: ['paragraph'],
  heading: ['heading'],
  blockquote: ['blockquote', 'alert'],
  code: ['code_block', 'mermaid'],
  list: ['bullet_list', 'ordered_list'],
  listItem: ['list_item'],
  table: ['table'],
  tableRow: ['table_header_row', 'table_row'],
  thematicBreak: ['hr'],
  html: ['html_block'],
  yaml: ['front_matter'],
  math: ['math_block'],
  footnoteDefinition: ['footnote_definition'],
};

function compatible(md: MdNode, pm: PmNode): boolean {
  const ok = COMPATIBLE[md.type]?.includes(pm.type.name) ?? false;
  if (!ok) return false;
  // A code fence is a mermaid node exactly when its language says so.
  if (md.type === 'code') return (md.lang?.toLowerCase() === 'mermaid') === (pm.type.name === 'mermaid');
  return true;
}

/**
 * What building a map carries: the source, the runs found so far, and how far the syntax tree's offsets are behind
 * offsets in `info.text` (F-48: the Markdown parser skips one byte-order mark at the start of the text without counting
 * it; `info.text` has already lost the file's own mark, so one left there is a second one, and every offset is 1 short).
 */
type Mapping = { info: SourceInfo; shift: number; runs: QuoteRun[] };
type MdPoint = { offset?: number } | undefined;
const offsetIn = (m: Mapping, point: MdPoint): number | undefined => (point?.offset == null ? undefined : point.offset + m.shift);

/** Record literal source runs only after the syntax tree's text agrees exactly with the editor text. */
function collectQuoteRuns(m: Mapping, md: MdNode, pm: PmNode, start: number): void {
  const source = m.info.text;
  const { runs } = m;
  const text = pm.textBetween(0, pm.content.size, undefined, leafText);
  let offset = 0;
  const first = runs.length;
  const walk = (n: MdNode): boolean => {
    if (n.type === 'break') return text[offset++] === '\n';
    if (n.children) return n.children.every(walk);
    const { value } = n;
    if (value === undefined || !text.startsWith(value, offset)) return false;
    let from = offsetIn(m, n.position?.start);
    let to = offsetIn(m, n.position?.end);
    if (from !== undefined && to !== undefined) {
      if (n.type === 'inlineCode') {
        const open = from;
        while (from < to && source[from] === '`') from++;
        to -= from - open;
        if (to - from === value.length + 2 && source[from] === ' ' && source[to - 1] === ' ') { from++; to--; }
      } else if (n.type === 'code') {
        if (source[from] === '`' || source[from] === '~') {
          const openingEnd = source.indexOf('\n', from);
          from = openingEnd === -1 ? to : openingEnd + 1;
        }
        to = Math.min(to, from + value.length);
      }
      if ((n.type === 'text' || n.type === 'inlineCode' || n.type === 'code') &&
          value.length > 0 && to - from === value.length && source.startsWith(value, from)) {
        const pos = start + offset;
        const previous = runs.length > first ? runs[runs.length - 1] : undefined;
        if (previous && previous.pos + previous.length === pos && previous.from + previous.length === from) previous.length += value.length;
        else runs.push({ pos, from, length: value.length });
      }
    }
    offset += value.length;
    return true;
  };
  if (!walk(md) || offset !== text.length) runs.length = first;
}

function rangeOf(m: Mapping, md: MdNode, pm: PmNode, pmPos: number): BlockRange | null {
  if (!compatible(md, pm)) return null;
  const from = offsetIn(m, md.position?.start);
  const to = offsetIn(m, md.position?.end);
  if (from == null || to == null || to <= from) return null;
  if (pm.isTextblock && pm.content.size > 0) collectQuoteRuns(m, md, pm, pmPos + 1);
  return {
    from,
    to,
    startLine: lineOfOffset(m.info, from),
    endLine: lineOfOffset(m.info, Math.max(from, to - 1)),
    pmPos,
    pmSize: pm.nodeSize,
  };
}

// Containers whose mdast children line up with the ProseMirror node's children one to one.
const CONTAINERS = new Set(['list', 'listItem', 'blockquote', 'table']);

/**
 * F-19: the children the editor draws. It draws nothing for a link reference definition (`[x]: https://...`), so one
 * has no editor node to pair with; every other child must still pair with a node of a compatible type.
 */
function drawnChildren(children: MdNode[]): MdNode[] {
  return children.some((c) => c.type === 'definition') ? children.filter((c) => c.type !== 'definition') : children;
}

function childRanges(m: Mapping, md: MdNode, pm: PmNode, pmPos: number): BlockRange[] | undefined {
  if (!CONTAINERS.has(md.type) || !md.children) return undefined;
  const children = drawnChildren(md.children);
  if (children.length !== pm.childCount) return undefined;
  const out: BlockRange[] = [];
  const firstRun = m.runs.length;
  let pos = pmPos + 1;
  for (let i = 0; i < children.length; i++) {
    const child = pm.child(i);
    const r = rangeOf(m, children[i], child, pos);
    if (!r) { m.runs.length = firstRun; return undefined; }
    const nested = childRanges(m, children[i], child, pos);
    if (nested) r.children = nested;
    out.push(r);
    pos += child.nodeSize;
  }
  return out;
}

/**
 * Maps each top-level mdast block the editor draws to its editor node. `coarse` is true when that cannot be done block
 * for block (different counts or node types, a bare \r in the text, or a CR-only file); coarse maps have no blocks.
 */
export function buildSourceMap(info: SourceInfo, root: MdastRoot, doc: PmNode): SourceMap {
  const top = drawnChildren(root.children as MdNode[]);
  if (info.eol === 'cr' || hasLoneCr(info.text) || top.length !== doc.childCount) return { coarse: true, blocks: [], info };
  const m: Mapping = { info, shift: info.text.charCodeAt(0) === 0xfeff ? 1 : 0, runs: [] };
  const blocks: BlockRange[] = [];
  let pos = 0;
  for (let i = 0; i < top.length; i++) {
    const md = top[i];
    const pm = doc.child(i);
    const r = rangeOf(m, md, pm, pos);
    if (!r) return { coarse: true, blocks: [], info };
    const nested = childRanges(m, md, pm, pos);
    if (nested) r.children = nested;
    blocks.push(r);
    pos += pm.nodeSize;
  }
  return { coarse: false, blocks, info, quoteRuns: m.runs };
}

/**
 * Where a source line goes. The deepest block holding the line, when one does. Otherwise a position: a line that no
 * block at some level holds (a blank line, or a link definition's line) goes to the start of the next block at that
 * level, and after the last one to the end of the level. F-45: inside a container that is the next child, or after its
 * last child the container's end, not the container's start.
 */
function placeLine(blocks: BlockRange[], line: number): BlockRange | number | null {
  let level = blocks;
  let parent: BlockRange | null = null;
  for (;;) {
    const hit = level[firstAtLeast(level, line, (b) => b.endLine)];
    if (hit && hit.startLine <= line) {
      if (!hit.children) return hit;
      parent = hit;
      level = hit.children;
      continue;
    }
    // No block at this level holds the line. The first block ending at or after it starts after it.
    if (parent && line === parent.startLine) return parent;
    if (hit) return hit.pmPos;
    if (parent) return parent.pmPos + parent.pmSize - 1;
    const last = level[level.length - 1];
    return last ? last.pmPos + last.pmSize : null;
  }
}

function firstAtLeast<T>(items: readonly T[], value: number, key: (item: T) => number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (key(items[mid]) < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const codeStarts = new WeakMap<PmNode, number[]>();
function codeLineStarts(node: PmNode): number[] {
  let starts = codeStarts.get(node);
  if (!starts) {
    const text = node.textContent;
    starts = [0];
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    codeStarts.set(node, starts);
  }
  return starts;
}

/**
 * Where a code block's first text line sits relative to the block's first source line, read from the source (F-46): a
 * fenced block spends a line on its opening fence (1), and on a closing fence when it has one; an indented block spends
 * none (0). -1 when the block's span does not fit its shape.
 */
function codeLineOffset(info: SourceInfo, block: BlockRange, node: PmNode): number {
  const lines = codeLineStarts(node).length;
  const span = block.endLine - block.startLine + 1;
  const first = info.text[block.from];
  if (first === '`' || first === '~') return span === lines + 1 || span === lines + 2 ? 1 : -1;
  return span === lines ? 0 : -1;
}

const childStarts = new WeakMap<PmNode, number[]>();
/** Where each child of a node starts, then its content size. Built once per node. */
function childStartsOf(node: PmNode): number[] {
  let starts = childStarts.get(node);
  if (!starts) {
    const made: number[] = [];
    node.forEach((_child, offset) => { made.push(offset); });
    made.push(node.content.size);
    childStarts.set(node, made);
    starts = made;
  }
  return starts;
}

/**
 * What node.textBetween(from, to, undefined, leafText) reads, starting at the child that holds `from`. ProseMirror walks
 * every child before `from`, so asking for each of thousands of lines in one paragraph was quadratic (R153: 5,000 threads
 * across 16,666 soft line breaks spent 0.34 s here on the dev machine).
 */
function textNear(node: PmNode, from: number, to: number): string {
  const starts = childStartsOf(node);
  let text = '';
  for (let i = firstAtLeast(starts, from + 1, (s) => s) - 1; i < node.childCount && starts[i] < to; i++) {
    const child = node.child(i);
    const at = starts[i];
    if (child.isText) text += child.text!.slice(Math.max(from, at) - at, to - at);
    else if (child.isLeaf) text += leafText(child);
    else text += child.textBetween(Math.max(0, from - at - 1), Math.min(child.content.size, to - at - 1), undefined, leafText);
  }
  return text;
}

/** F-47: a text offset in a textblock, moved forward one when it falls between the two halves of a surrogate pair. */
function snapToCodePoint(node: PmNode, offset: number): number {
  if (offset <= 0 || offset >= node.content.size) return offset;
  return splitsPair(textNear(node, offset - 1, offset + 1), 1) ? offset + 1 : offset;
}

/**
 * The editor position for a source line, or null when the line is outside the document.
 * A blank line between blocks maps to the start of the next block (people comment on blank lines on GitHub, and the
 * comment must land somewhere visible); a blank line after the last block maps to that block's end. The same holds
 * between the children of a list, list item or block quote (placeLine).
 */
export function lineToPos(map: SourceMap, doc: PmNode, line: number, insideClosingFence = false): number | null {
  if (map.coarse || !Number.isInteger(line) || line < 1 || line > map.info.lineCount) return null;
  const block = placeLine(map.blocks, line);
  if (block === null || typeof block === 'number') return block;
  if (line === block.startLine) return block.pmPos;
  const node = indexDocument(doc).nodes.get(block.pmPos);
  if (!node || !node.isTextblock) return block.pmPos;
  const start = block.pmPos + 1;
  const spanLines = block.endLine - block.startLine + 1;
  if (node.type.spec.code) {
    const starts = codeLineStarts(node);
    const offsetLine = codeLineOffset(map.info, block, node);
    const idx = line - block.startLine - offsetLine;
    if (offsetLine >= 0 && idx >= 0 && idx < starts.length) return start + starts[idx];
    if (insideClosingFence && offsetLine === 1 && idx === starts.length) return start + node.content.size;
    return block.pmPos;
  }
  // Prose: approximate by the share of lines passed, at a whole character.
  return start + snapToCodePoint(node, Math.round(node.content.size * ((line - block.startLine) / spanLines)));
}

function blockAtPos(map: SourceMap, pos: number): BlockRange | null {
  if (map.coarse || pos < 0) return null;
  let found: BlockRange | null = null;
  let level = map.blocks;
  for (;;) {
    const hit = level[firstAtLeast(level, pos + 1, (b) => b.pmPos + b.pmSize)];
    if (!hit || pos < hit.pmPos) break;
    found = hit;
    if (!hit.children) break;
    level = hit.children;
  }
  return found;
}

/** The source line for an editor position (the start line of the deepest block holding it), or null. */
export function posToLine(map: SourceMap, pos: number): number | null {
  return blockAtPos(map, pos)?.startLine ?? null;
}

function quoteRunAt(runs: readonly QuoteRun[], pos: number): QuoteRun | undefined {
  const run = runs[firstAtLeast(runs, pos + 1, (r) => r.pos) - 1];
  return run && pos < run.pos + run.length ? run : undefined;
}

/** Move structural endpoints inward to textblock content, searching only inside the selection. */
export function trimRenderedSelection(doc: PmNode, from: number, to: number) {
  if (from >= to) return null;

  function edge(pos: number, limit: number, dir: 1 | -1): number | null {
    const resolved = doc.resolve(pos);
    const { parent, parentOffset } = resolved;
    if (parent.isTextblock && (dir === 1 ? parentOffset < parent.content.size : parentOffset > 0)) return pos;

    const inside = (at: number) => (limit - at) * dir > 0;
    function search(node: PmNode, index: number, at: number): number | null {
      for (; index >= 0 && index < node.childCount && inside(at); index += dir) {
        const child = node.child(index);
        const content = at + dir;
        if (inside(content) && child.content.size > 0) {
          if (child.isTextblock) return content;
          const found = search(child, dir === 1 ? 0 : child.childCount - 1, content);
          if (found !== null) return found;
        }
        at += child.nodeSize * dir;
      }
      return null;
    }

    // Climb out of the starting block, then descend into the first textblock in the chosen direction.
    const firstDepth = parent.isTextblock ? resolved.depth - 1 : resolved.depth;
    for (let depth = firstDepth; depth >= 0; depth--) {
      const index = dir === 1 ? resolved.indexAfter(depth) : resolved.index(depth) - 1;
      const at = dir === 1 ? resolved.after(depth + 1) : resolved.before(depth + 1);
      if (!inside(at)) break;
      const found = search(resolved.node(depth), index, at);
      if (found !== null) return found;
    }
    return null;
  }

  const start = edge(from, to, 1);
  if (start === null) return null;
  const end = edge(to, start, -1);
  return end === null ? null : { from: start, to: end };
}

/** Lines for the first and last selected characters, using the holding blocks at unmapped endpoints. */
export function renderedSelectionLines(map: SourceMap, from: number, to: number) {
  if (map.coarse || from >= to) return null;
  function line(pos: number, edge: 'startLine' | 'endLine') {
    const run = map.quoteRuns && quoteRunAt(map.quoteRuns, pos);
    return run ? lineOfOffset(map.info, run.from + pos - run.pos) : blockAtPos(map, pos)?.[edge];
  }
  const startLine = line(from, 'startLine');
  const endLine = line(to - 1, 'endLine');
  return startLine === undefined || endLine === undefined ? null : { startLine, endLine };
}

/** Index the immutable rendered document once so reading a quote skips text before the selection. */
export function renderedQuoteReader(doc: PmNode): (from: number, to: number) => AnchorQuote {
  type Span = { from: number; to: number; text: string; leaf: boolean };
  type Block = { from: number; to: number; spans: Span[]; textblock: boolean };
  const blocks: Block[] = [];
  function span(node: PmNode, from: number): Span | null {
    const text = node.text ?? (node.isLeaf ? node.type.spec.leafText?.(node) : undefined);
    return text ? { from, to: from + node.nodeSize, text, leaf: !node.isText } : null;
  }
  doc.descendants((node, from) => {
    if (node.isTextblock) {
      const spans: Span[] = [];
      node.descendants((child, pos) => {
        const part = span(child, from + 1 + pos);
        if (part) spans.push(part);
      });
      blocks.push({ from, to: from + node.nodeSize, spans, textblock: true });
      return false;
    }
    if (node.isLeaf) {
      const part = span(node, from);
      if (part) blocks.push({ from, to: part.to, spans: [part], textblock: false });
    }
  });
  function read(block: Block, from: number, to: number): string {
    let text = '';
    const { spans } = block;
    for (let i = firstAtLeast(spans, from + 1, (part) => part.to); i < spans.length && spans[i].from < to; i++) {
      const part = spans[i];
      text += part.leaf ? part.text : part.text.slice(Math.max(0, from - part.from), to - part.from);
    }
    return text;
  }
  return (from, to) => {
    const first = firstAtLeast(blocks, from + 1, (block) => block.to);
    let last = first;
    const selected: string[] = [];
    // As in doc.textBetween(from, to, '\n'), even an empty textblock separates other blocks.
    for (let i = first; i < blocks.length && blocks[i].from < to; i++) {
      selected.push(read(blocks[i], from, to));
      last = i;
    }
    const start = blocks[first];
    const end = blocks[last];
    return {
      exact: selected.join('\n'),
      prefix: start?.textblock && start.from < from ? read(start, from - 32, from).replace(/^[\uDC00-\uDFFF]/, '') : '',
      suffix: end?.textblock && to < end.to ? read(end, to, to + 32).replace(/[\uD800-\uDBFF]$/, '') : '',
    };
  };
}

// Inline atoms (images, hard breaks) become one placeholder character so text offsets equal editor offsets.
const ATOM = '\uFFFC';
const leafText = (node: PmNode) => (node.type.name === 'hardbreak' ? '\n' : ATOM);

const isWhitespace = (c: string) => c === ' ' || c === '\n' || c === '\r' || c === '\t';

/**
 * Estimates source lines for Rendered quote ranking. The scan reads from `from` up to its last match or its limit.
 * Null means the text could not be aligned. False means the character budget cut the scan short.
 */
function alignToSource(source: string, from: number, to: number, text: string, budget?: QuoteBudget): { offsets: Uint32Array; next: number } | null | false {
  const offsets = new Uint32Array(text.length);
  const limit = Math.min(to, from + (budget?.chars ?? Infinity));
  let ptr = from;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === ATOM) {
      offsets[i] = ptr;
      continue;
    }
    let j = ptr;
    while (j < limit && !(source[j] === ch || (isWhitespace(ch) && isWhitespace(source[j])))) j++;
    if (j === limit) {
      if (budget) budget.chars -= limit - from;
      return limit < to ? false : null;
    }
    offsets[i] = j;
    ptr = j + 1;
  }
  if (budget) budget.chars -= ptr - from;
  return { offsets, next: ptr };
}

function leafRanges(blocks: BlockRange[], out: BlockRange[] = []): BlockRange[] {
  for (const b of blocks) {
    if (b.children) leafRanges(b.children, out);
    else out.push(b);
  }
  return out;
}

const COMBINING_MARK = /\p{M}/u;
const isLowSurrogate = (c: string) => c >= '\uDC00' && c <= '\uDFFF';

/** A match must not start or end inside a surrogate pair, nor stop in front of a combining mark of its last letter. */
function boundariesOk(text: string, at: number, end: number): boolean {
  if (isLowSurrogate(text[at])) return false;
  const next = text[end];
  return next === undefined || !(isLowSurrogate(next) || COMBINING_MARK.test(next));
}

function scoreOf(text: string, at: number, end: number, q: AnchorQuote): number {
  let before = 0;
  let after = 0;
  while (before < Math.min(at, q.prefix.length) && text[at - 1 - before] === q.prefix[q.prefix.length - 1 - before]) before++;
  while (after < Math.min(text.length - end, q.suffix.length) && text[end + after] === q.suffix[after]) after++;
  return before + after;
}

type TextBlock = { pos: number; node: PmNode; text?: string };
const documents = new WeakMap<PmNode, { nodes: Map<number, PmNode>; blocks: TextBlock[] }>();
function indexDocument(doc: PmNode) {
  let index = documents.get(doc);
  if (!index) {
    const nodes = new Map<number, PmNode>();
    const blocks: TextBlock[] = [];
    doc.descendants((node, pos) => {
      nodes.set(pos, node);
      if (node.isTextblock) blocks.push({ node, pos });
      return !node.isTextblock;
    });
    index = { nodes, blocks };
    documents.set(doc, index);
  }
  return index;
}

/** Put a widget or scroll target inside the line's textblock when it starts at a block boundary. */
export function lineAnchorPos(doc: PmNode, pos: number): number {
  const { blocks, nodes } = indexDocument(doc);
  const node = nodes.get(pos);
  if (!node) return pos;
  const first = blocks[firstAtLeast(blocks, pos, (block) => block.pos)];
  return first && first.pos < pos + node.nodeSize ? first.pos + 1 : pos;
}

const leavesByMap = new WeakMap<SourceMap, BlockRange[]>();
type QuoteRange = { from: number; to: number };
type QuoteMatch = QuoteRange & { source?: QuoteRange };
export type QuoteBudget = { chars: number; candidates: number };

// Knuth–Morris–Pratt keeps overlapping matches linear, including long runs of the same character.
function failureTable(exact: string): Uint32Array {
  const table = new Uint32Array(exact.length);
  for (let i = 1, matched = 0; i < exact.length; i++) {
    while (matched && exact[i] !== exact[matched]) matched = table[matched - 1];
    if (exact[i] === exact[matched]) matched++;
    table[i] = matched;
  }
  return table;
}

function scanMatches(text: string, exact: string, table: Uint32Array, visit: (at: number, end: number) => boolean): boolean {
  if (exact.length === 1) {
    for (let at = text.indexOf(exact); at !== -1; at = text.indexOf(exact, at + 1)) {
      if (boundariesOk(text, at, at + 1) && !visit(at, at + 1)) return false;
    }
  } else {
    for (let i = 0, matched = 0; i < text.length; i++) {
      while (matched && text[i] !== exact[matched]) matched = table[matched - 1];
      if (text[i] === exact[matched]) matched++;
      if (matched === exact.length) {
        const at = i + 1 - matched;
        if (boundariesOk(text, at, i + 1) && !visit(at, i + 1)) return false;
        matched = table[matched - 1];
      }
    }
  }
  return true;
}

function withSource(match: QuoteMatch | null, runs: readonly QuoteRun[] | undefined): QuoteMatch | null {
  if (!match || !runs?.length) return match;
  const run = quoteRunAt(runs, match.from);
  if (run && match.to <= run.pos + run.length) {
    match.source = { from: run.from + match.from - run.pos, to: run.from + match.to - run.pos };
  }
  return match;
}

/**
 * Finds a quote near a source line: first on that line, then on lines within ±5 (nearest first, by the line each match
 * is actually on), with the prefix and suffix choosing between repeats. Returns null rather than guessing, including
 * when the best matches tie.
 */
export function locateQuote(doc: PmNode, map: SourceMap, line: number, q: AnchorQuote, budget?: QuoteBudget): QuoteRange | null {
  const match = locateQuoteMatch(doc, map, line, q, budget);
  return match && { from: match.from, to: match.to };
}

/** Also returns the corresponding Markdown offsets when the rendered characters can be aligned to them. */
export function locateQuoteMatch(doc: PmNode, map: SourceMap, line: number, q: AnchorQuote, budget?: QuoteBudget): QuoteMatch | null {
  if (!q.exact || (budget && (budget.chars <= 0 || budget.candidates <= 0))) return null;
  const { nodes, blocks } = indexDocument(doc);
  const { info } = map;
  const table = failureTable(q.exact);
  let remaining = 1000;
  let best: QuoteMatch | null = null;
  let distance = Infinity;
  let score = -1;
  let tied = false;

  // Charge for a whole textblock before extracting or scanning it. This also bounds failed searches.
  const charge = (size: number) => {
    if (!budget) return true;
    const allowed = budget.chars >= size;
    budget.chars = Math.max(0, budget.chars - size);
    return allowed;
  };
  const scan = (start: number, end: number, block?: BlockRange): boolean => {
    const lead = nodes.get(start);
    const rowLike = lead?.type.name === 'table_row' || lead?.type.name === 'table_header_row';
    let ptr = block?.from ?? 0;
    for (let i = firstAtLeast(blocks, start, (b) => b.pos); i < blocks.length && blocks[i].pos < end; i++) {
      const entry = blocks[i];
      const { pos, node } = entry;
      if (!charge(Math.max(1, node.content.size))) return false;
      const text = entry.text ??= node.textBetween(0, node.content.size, undefined, leafText);
      const codeOffset = block && node.type.spec.code ? codeLineOffset(info, block, node) : -1;
      const aligned = block && !rowLike && ptr < block.to
        ? alignToSource(info.text, codeOffset === 1 ? info.lineStarts[block.startLine] ?? ptr : ptr, block.to, text, budget)
        : null;
      if (aligned === false) return false;
      if (aligned) ptr = aligned.next;
      let codeLine = 0;
      const starts = codeOffset >= 0 ? codeLineStarts(node) : [];
      if (!scanMatches(text, q.exact, table, (at, matchEnd) => {
        if (budget && budget.candidates === 0) return false;
        if (budget) budget.candidates--;
        let delta = 0;
        if (block) {
          let foundLine = block.startLine;
          if (codeOffset >= 0) {
            while (codeLine + 1 < starts.length && starts[codeLine + 1] <= at) codeLine++;
            foundLine += codeOffset + codeLine;
          } else if (!rowLike) {
            foundLine = aligned ? lineOfOffset(info, aligned.offsets[at]) :
              block.startLine + Math.floor(at / node.content.size * (block.endLine - block.startLine + 1));
          }
          delta = Math.abs(Math.min(foundLine, block.endLine) - line);
        }
        if (delta > QUOTE_WINDOW) return true;
        if (--remaining < 0) return false;
        if (delta > distance) return true;
        const context = scoreOf(text, at, matchEnd, q);
        if (delta < distance || context > score) {
          distance = delta;
          score = context;
          tied = false;
          best = { from: pos + 1 + at, to: pos + 1 + matchEnd };
        } else if (context === score) tied = true;
        return true;
      })) return false;
    }
    return true;
  };

  if (map.coarse) {
    if (!scan(0, doc.content.size)) return null;
  } else {
    let leaves = leavesByMap.get(map);
    if (!leaves) { leaves = leafRanges(map.blocks); leavesByMap.set(map, leaves); }
    for (let i = firstAtLeast(leaves, line - QUOTE_WINDOW, (b) => b.endLine); i < leaves.length && leaves[i].startLine <= line + QUOTE_WINDOW; i++) {
      const b = leaves[i];
      if (!scan(b.pmPos, b.pmPos + b.pmSize, b)) return null;
    }
  }
  return tied ? null : withSource(best, map.quoteRuns);
}
