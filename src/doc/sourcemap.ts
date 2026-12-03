// Source map: top-level blocks (and the children of lists, block quotes and tables) to source ranges and editor positions.
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import type { AnchorQuote } from '../../shared/metadata';
import { hasLoneCr, lineOfOffset, type MdastRoot, type SourceInfo } from './source';

export type BlockRange = {
  /** Source offsets into SourceInfo.text; `to` is exclusive. */
  from: number;
  to: number;
  /** 1-indexed lines, GitHub's numbering. */
  startLine: number;
  endLine: number;
  /** Editor position just before the block, and the block's size. */
  pmPos: number;
  pmSize: number;
  children?: BlockRange[];
};

export type SourceMap = { coarse: boolean; blocks: BlockRange[]; info: SourceInfo };

type MdNode = { type: string; lang?: string | null; children?: MdNode[]; position?: { start: { offset?: number }; end: { offset?: number } } };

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

function rangeOf(info: SourceInfo, md: MdNode, pm: PmNode, pmPos: number): BlockRange | null {
  if (!compatible(md, pm)) return null;
  const from = md.position?.start.offset;
  const to = md.position?.end.offset;
  if (from == null || to == null || to <= from) return null;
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

function childRanges(info: SourceInfo, md: MdNode, pm: PmNode, pmPos: number): BlockRange[] | undefined {
  if (!CONTAINERS.has(md.type) || !md.children || md.children.length !== pm.childCount) return undefined;
  const out: BlockRange[] = [];
  let pos = pmPos + 1;
  for (let i = 0; i < md.children.length; i++) {
    const child = pm.child(i);
    const r = rangeOf(info, md.children[i], child, pos);
    if (!r) return undefined;
    const nested = childRanges(info, md.children[i], child, pos);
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
  let pos = 0;
  for (let i = 0; i < root.children.length; i++) {
    const md = root.children[i] as MdNode;
    const pm = doc.child(i);
    const r = rangeOf(info, md, pm, pos);
    if (!r) return { coarse: true, blocks: [], info };
    const nested = childRanges(info, md, pm, pos);
    if (nested) r.children = nested;
    blocks.push(r);
    pos += pm.nodeSize;
  }
  return { coarse: false, blocks, info };
}

function deepestForLine(blocks: BlockRange[], line: number): BlockRange | null {
  for (const b of blocks) {
    if (line >= b.startLine && line <= b.endLine) {
      return (b.children && deepestForLine(b.children, line)) || b;
    }
  }
  return null;
}

function nextBlockAfter(blocks: BlockRange[], line: number): BlockRange | null {
  for (const b of blocks) if (b.startLine > line) return b;
  return null;
}

// Where a code block's first text line sits relative to the block's first source line: a fenced block spends a line on
// its opening fence, an indented one does not. -1 when the block's span does not fit either shape.
function codeLineOffset(block: BlockRange, node: PmNode): number {
  const lines = node.textContent.split('\n').length;
  const span = block.endLine - block.startLine + 1;
  return span === lines + 2 ? 1 : span === lines ? 0 : -1;
}

/**
 * The editor position for a source line, or null when the line is outside the document.
 * A blank line between blocks maps to the start of the next block (people comment on blank lines on GitHub, and the
 * comment must land somewhere visible); a blank line after the last block maps to that block's end.
 */
export function lineToPos(map: SourceMap, doc: PmNode, line: number): number | null {
  if (map.coarse || !Number.isInteger(line) || line < 1 || line > map.info.lineCount) return null;
  const block = deepestForLine(map.blocks, line);
  if (!block) {
    const next = nextBlockAfter(map.blocks, line);
    if (next) return next.pmPos;
    const last = map.blocks[map.blocks.length - 1];
    return last ? last.pmPos + last.pmSize : null;
  }
  if (line === block.startLine) return block.pmPos;
  const node = doc.nodeAt(block.pmPos);
  if (!node || !node.isTextblock) return block.pmPos;
  const start = block.pmPos + 1;
  const spanLines = block.endLine - block.startLine + 1;
  if (node.type.spec.code) {
    const lines = node.textContent.split('\n');
    const offsetLine = codeLineOffset(block, node);
    const idx = line - block.startLine - offsetLine;
    if (offsetLine >= 0 && idx >= 0 && idx < lines.length) {
      let pos = start;
      for (let i = 0; i < idx; i++) pos += lines[i].length + 1;
      return pos;
    }
    return block.pmPos;
  }
  // Prose: approximate by the share of lines passed.
  return start + Math.round(node.content.size * ((line - block.startLine) / spanLines));
}

/** The source line for an editor position (the start line of the deepest block holding it), or null. */
export function posToLine(map: SourceMap, pos: number): number | null {
  if (map.coarse || pos < 0) return null;
  let found: BlockRange | null = null;
  let level = map.blocks;
  for (;;) {
    const hit = level.find((b) => pos >= b.pmPos && pos < b.pmPos + b.pmSize);
    if (!hit) break;
    found = hit;
    if (!hit.children) break;
    level = hit.children;
  }
  return found ? found.startLine : null;
}

/** A match in the editor and the source line it sits on. */
type Candidate = { from: number; to: number; line: number; score: number };

function commonSuffix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

function commonPrefix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

// Inline atoms (images, hard breaks) become one placeholder character so text offsets equal editor offsets.
const ATOM = '\uFFFC';
const leafText = (node: PmNode) => (node.type.name === 'hardbreak' ? '\n' : ATOM);

const isWhitespace = (c: string) => c === ' ' || c === '\n' || c === '\r' || c === '\t';

/**
 * Maps each character of a text block's rendered text to its offset in the block's Markdown source, by walking both in
 * order (markup characters in the source are skipped, a line break in the source stands for a space). Returns null when
 * the two cannot be lined up, for example because an entity became a different character.
 */
function alignToSource(source: string, from: number, text: string): { offsets: number[]; next: number } | null {
  const offsets: number[] = new Array(text.length);
  let ptr = from;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === ATOM) {
      offsets[i] = ptr;
      continue;
    }
    let j = ptr;
    while (j < source.length && !(source[j] === ch || (isWhitespace(ch) && isWhitespace(source[j])))) j++;
    if (j >= source.length) return null;
    offsets[i] = j;
    ptr = j + 1;
  }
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
  return commonSuffix(text.slice(0, at), q.prefix) + commonPrefix(text.slice(end), q.suffix);
}

function matchesIn(text: string, q: AnchorQuote, visit: (at: number, end: number) => void) {
  let at = text.indexOf(q.exact);
  while (at !== -1) {
    const end = at + q.exact.length;
    if (boundariesOk(text, at, end)) visit(at, end);
    at = text.indexOf(q.exact, at + 1);
  }
}

function collectAll(doc: PmNode, q: AnchorQuote): Candidate[] {
  const out: Candidate[] = [];
  doc.nodesBetween(0, doc.content.size, (node, pos) => {
    if (!node.isTextblock) return true;
    const text = node.textBetween(0, node.content.size, undefined, leafText);
    matchesIn(text, q, (at, end) => out.push({ from: pos + 1 + at, to: pos + 1 + end, line: 0, score: scoreOf(text, at, end, q) }));
    return false;
  });
  return out;
}

/** Matches inside one mapped block, each with its own source line (not the block's). */
function collectInBlock(doc: PmNode, map: SourceMap, block: BlockRange, q: AnchorQuote, out: Candidate[]) {
  const { info } = map;
  const lead = doc.nodeAt(block.pmPos);
  const rowLike = lead?.type.name === 'table_row' || lead?.type.name === 'table_header_row';
  const source = info.text.slice(0, block.to);
  let ptr = block.from;
  doc.nodesBetween(block.pmPos, block.pmPos + block.pmSize, (node, pos) => {
    if (!node.isTextblock) return true;
    const text = node.textBetween(0, node.content.size, undefined, leafText);
    const aligned = node.type.spec.code || rowLike ? null : alignToSource(source, ptr, text);
    if (aligned) ptr = aligned.next;
    matchesIn(text, q, (at, end) => {
      let line: number;
      if (node.type.spec.code && codeLineOffset(block, node) >= 0) {
        line = block.startLine + codeLineOffset(block, node) + text.slice(0, at).split('\n').length - 1;
      } else if (rowLike) {
        line = block.startLine;
      } else if (aligned) {
        line = lineOfOffset(info, aligned.offsets[at]);
      } else {
        // Could not line the text up with the source: spread the block's lines over its text.
        const share = node.content.size === 0 ? 0 : at / node.content.size;
        line = block.startLine + Math.floor(share * (block.endLine - block.startLine + 1));
      }
      out.push({ from: pos + 1 + at, to: pos + 1 + end, line: Math.min(Math.max(line, block.startLine), block.endLine), score: scoreOf(text, at, end, q) });
    });
    return false;
  });
}

/**
 * Finds a quote near a source line: first on that line, then on lines within ±5 (nearest first, by the line each match
 * is actually on), with the prefix and suffix choosing between repeats. Returns null rather than guessing, including
 * when the best matches tie.
 */
export function locateQuote(doc: PmNode, map: SourceMap, line: number, q: AnchorQuote): { from: number; to: number } | null {
  if (!q.exact) return null;
  let all: Candidate[];
  if (map.coarse) {
    all = collectAll(doc, q);
  } else {
    all = [];
    for (const b of leafRanges(map.blocks)) {
      const gap = line < b.startLine ? b.startLine - line : line > b.endLine ? line - b.endLine : 0;
      if (gap > QUOTE_WINDOW) continue;
      collectInBlock(doc, map, b, q, all);
    }
    all = all.filter((c) => Math.abs(c.line - line) <= QUOTE_WINDOW);
  }
  if (all.length === 0) return null;
  // Coarse maps know no lines, so they rank by score alone.
  const distance = (c: Candidate) => (map.coarse ? 0 : Math.abs(c.line - line));
  const nearest = Math.min(...all.map(distance));
  const tier = all.filter((c) => distance(c) === nearest);
  const best = Math.max(...tier.map((c) => c.score));
  const top = tier.filter((c) => c.score === best);
  return top.length === 1 ? { from: top[0].from, to: top[0].to } : null;
}
