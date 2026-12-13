// Source map: top-level blocks (and the children of lists, block quotes and tables) to source ranges and editor positions.
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import type { AnchorQuote } from '../../shared/metadata';
import type { DocMap, MapBlock, QuoteRun } from './guard-protocol';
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

/** Record literal source runs only after the syntax tree's text agrees exactly with the editor text. */
function collectQuoteRuns(source: string, md: MdNode, pm: PmNode, start: number, runs: QuoteRun[]): void {
  const text = pm.textBetween(0, pm.content.size, undefined, leafText);
  let offset = 0;
  const first = runs.length;
  const walk = (n: MdNode): boolean => {
    if (n.type === 'break') return text[offset++] === '\n';
    if (n.children) return n.children.every(walk);
    const { value } = n;
    if (value === undefined || !text.startsWith(value, offset)) return false;
    let from = n.position?.start.offset;
    let to = n.position?.end.offset;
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

function rangeOf(info: SourceInfo, md: MdNode, pm: PmNode, pmPos: number, runs: QuoteRun[]): BlockRange | null {
  if (!compatible(md, pm)) return null;
  const from = md.position?.start.offset;
  const to = md.position?.end.offset;
  if (from == null || to == null || to <= from) return null;
  if (pm.isTextblock && pm.content.size > 0) collectQuoteRuns(info.text, md, pm, pmPos + 1, runs);
  return {
    from,
    to,
    startLine: lineOfOffset(info, from),
    endLine: lineOfOffset(info, Math.max(from, to - 1)),
    pmPos,
    pmSize: pm.nodeSize,
  };
}

// Containers whose mdast children line up with the ProseMirror node's children one to one.
const CONTAINERS = new Set(['list', 'listItem', 'blockquote', 'table']);

function childRanges(info: SourceInfo, md: MdNode, pm: PmNode, pmPos: number, runs: QuoteRun[]): BlockRange[] | undefined {
  if (!CONTAINERS.has(md.type) || !md.children || md.children.length !== pm.childCount) return undefined;
  const out: BlockRange[] = [];
  const firstRun = runs.length;
  let pos = pmPos + 1;
  for (let i = 0; i < md.children.length; i++) {
    const child = pm.child(i);
    const r = rangeOf(info, md.children[i], child, pos, runs);
    if (!r) { runs.length = firstRun; return undefined; }
    const nested = childRanges(info, md.children[i], child, pos, runs);
    if (nested) r.children = nested;
    out.push(r);
    pos += child.nodeSize;
  }
  return out;
}

/**
 * Maps each top-level mdast block to its editor node. `coarse` is true when that cannot be done block for block
 * (different counts or node types, a bare \r in the text, or a CR-only file); coarse maps have no blocks.
 */
export function buildSourceMap(info: SourceInfo, root: MdastRoot, doc: PmNode): SourceMap {
  if (info.eol === 'cr' || hasLoneCr(info.text) || root.children.length !== doc.childCount) return { coarse: true, blocks: [], info };
  const blocks: BlockRange[] = [];
  const quoteRuns: QuoteRun[] = [];
  let pos = 0;
  for (let i = 0; i < root.children.length; i++) {
    const md = root.children[i] as MdNode;
    const pm = doc.child(i);
    const r = rangeOf(info, md, pm, pos, quoteRuns);
    if (!r) return { coarse: true, blocks: [], info };
    const nested = childRanges(info, md, pm, pos, quoteRuns);
    if (nested) r.children = nested;
    blocks.push(r);
    pos += pm.nodeSize;
  }
  return { coarse: false, blocks, info, quoteRuns };
}

function deepestForLine(blocks: BlockRange[], line: number): BlockRange | null {
  const b = blocks[firstAtLeast(blocks, line, (b) => b.endLine)];
  return b && b.startLine <= line ? (b.children && deepestForLine(b.children, line)) || b : null;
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

// Where a code block's first text line sits relative to the block's first source line: a fenced block spends a line on
// its opening fence, an indented one does not. -1 when the block's span does not fit either shape.
function codeLineOffset(block: BlockRange, node: PmNode): number {
  const lines = codeLineStarts(node).length;
  const span = block.endLine - block.startLine + 1;
  return span === lines + 2 ? 1 : span === lines ? 0 : -1;
}

/**
 * The editor position for a source line, or null when the line is outside the document.
 * A blank line between blocks maps to the start of the next block (people comment on blank lines on GitHub, and the
 * comment must land somewhere visible); a blank line after the last block maps to that block's end.
 */
export function lineToPos(map: SourceMap, doc: PmNode, line: number, insideClosingFence = false): number | null {
  if (map.coarse || !Number.isInteger(line) || line < 1 || line > map.info.lineCount) return null;
  const block = deepestForLine(map.blocks, line);
  if (!block) {
    const next = map.blocks[firstAtLeast(map.blocks, line + 1, (b) => b.startLine)];
    if (next) return next.pmPos;
    const last = map.blocks[map.blocks.length - 1];
    return last ? last.pmPos + last.pmSize : null;
  }
  if (line === block.startLine) return block.pmPos;
  const node = indexDocument(doc).nodes.get(block.pmPos);
  if (!node || !node.isTextblock) return block.pmPos;
  const start = block.pmPos + 1;
  const spanLines = block.endLine - block.startLine + 1;
  if (node.type.spec.code) {
    const starts = codeLineStarts(node);
    const offsetLine = codeLineOffset(block, node);
    const idx = line - block.startLine - offsetLine;
    if (offsetLine >= 0 && idx >= 0 && idx < starts.length) return start + starts[idx];
    if (insideClosingFence && offsetLine === 1 && idx === starts.length) return start + node.content.size;
    return block.pmPos;
  }
  // Prose: approximate by the share of lines passed.
  return start + Math.round(node.content.size * ((line - block.startLine) / spanLines));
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
      const codeOffset = block && node.type.spec.code ? codeLineOffset(block, node) : -1;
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
