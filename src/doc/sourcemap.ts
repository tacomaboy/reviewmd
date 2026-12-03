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

export type SourceMap = { coarse: boolean; blocks: BlockRange[] };

type MdNode = { type: string; children?: MdNode[]; position?: { start: { offset?: number }; end: { offset?: number } } };

const QUOTE_WINDOW = 5;

function rangeOf(info: SourceInfo, md: MdNode, pm: PmNode, pmPos: number): BlockRange | null {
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
 * (different counts, a bare \r in the text, or a CR-only file); coarse maps have no blocks.
 */
export function buildSourceMap(info: SourceInfo, root: MdastRoot, doc: PmNode): SourceMap {
  if (info.eol === 'cr' || hasLoneCr(info.text) || root.children.length !== doc.childCount) return { coarse: true, blocks: [] };
  const blocks: BlockRange[] = [];
  let pos = 0;
  for (let i = 0; i < root.children.length; i++) {
    const md = root.children[i] as MdNode;
    const pm = doc.child(i);
    const r = rangeOf(info, md, pm, pos);
    if (!r) return { coarse: true, blocks: [] };
    const nested = childRanges(info, md, pm, pos);
    if (nested) r.children = nested;
    blocks.push(r);
    pos += pm.nodeSize;
  }
  return { coarse: false, blocks };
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

/** The editor position for a source line, or null when the line is outside the document. */
export function lineToPos(map: SourceMap, doc: PmNode, line: number): number | null {
  if (map.coarse || !Number.isInteger(line) || line < 1) return null;
  const block = deepestForLine(map.blocks, line);
  if (!block) {
    // A blank line between blocks: the start of the next block.
    return nextBlockAfter(map.blocks, line)?.pmPos ?? null;
  }
  if (line === block.startLine) return block.pmPos;
  const node = doc.nodeAt(block.pmPos);
  if (!node || !node.isTextblock) return block.pmPos;
  const start = block.pmPos + 1;
  const spanLines = block.endLine - block.startLine + 1;
  if (node.type.spec.code) {
    const lines = node.textContent.split('\n');
    // A fenced block spends one line on each fence; an indented one does not.
    const offsetLine = spanLines === lines.length + 2 ? 1 : spanLines === lines.length ? 0 : -1;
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

type Candidate = { from: number; to: number; distance: number; score: number };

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
const leafText = (node: PmNode) => (node.type.name === 'hardbreak' ? '\n' : '\uFFFC');

function collect(doc: PmNode, from: number, to: number, distance: number, q: AnchorQuote, out: Candidate[]) {
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return true;
    const text = node.textBetween(0, node.content.size, undefined, leafText);
    const start = pos + 1;
    let at = text.indexOf(q.exact);
    while (at !== -1) {
      const end = at + q.exact.length;
      const score = commonSuffix(text.slice(0, at), q.prefix) + commonPrefix(text.slice(end), q.suffix);
      out.push({ from: start + at, to: start + end, distance, score });
      at = text.indexOf(q.exact, at + 1);
    }
    return false;
  });
}

function leafRanges(blocks: BlockRange[], out: BlockRange[] = []): BlockRange[] {
  for (const b of blocks) {
    if (b.children) leafRanges(b.children, out);
    else out.push(b);
  }
  return out;
}

/**
 * Finds a quote near a source line: first on that line, then on lines within ±5 (nearest first), with the
 * prefix and suffix choosing between repeats. Returns null rather than guessing.
 */
export function locateQuote(doc: PmNode, map: SourceMap, line: number, q: AnchorQuote): { from: number; to: number } | null {
  if (!q.exact) return null;
  const all: Candidate[] = [];
  if (map.coarse) {
    collect(doc, 0, doc.content.size, 0, q, all);
    if (all.length === 0) return null;
    const best = Math.max(...all.map((c) => c.score));
    const top = all.filter((c) => c.score === best);
    return top.length === 1 ? { from: top[0].from, to: top[0].to } : null;
  }
  for (const b of leafRanges(map.blocks)) {
    const distance = line < b.startLine ? b.startLine - line : line > b.endLine ? line - b.endLine : 0;
    if (distance > QUOTE_WINDOW) continue;
    collect(doc, b.pmPos, b.pmPos + b.pmSize, distance, q, all);
  }
  if (all.length === 0) return null;
  const nearest = Math.min(...all.map((c) => c.distance));
  const tier = all.filter((c) => c.distance === nearest);
  const best = tier.reduce((a, c) => (c.score > a.score ? c : a));
  return { from: best.from, to: best.to };
}
