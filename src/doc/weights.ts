// What a document costs to draw (R111, R120): pure and linear, shared by the parse Worker (which decides) and the page
// (which recomputes it on the document it materialized, R116).
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { MAX_AUTO_DIAGRAMS } from './guard-protocol';

/**
 * R111: the DOM nodes (elements and text nodes) each node type's view draws for the node itself; its content is counted
 * node by node. renderer/weights.test.ts and renderer/github-shape.test.ts measure these against the real node views,
 * and the e2e counts Chromium's DOM. A raw HTML block is counted here as shown without a preview (the note and the
 * closed "Show the HTML" disclosure, R118); a preview adds `PREVIEW_EXTRA` plus what parse5 built (htmlClearance).
 */
export const DRAWN: Readonly<Record<string, number>> = {
  doc: 1, paragraph: 1, heading: 1, blockquote: 1, code_block: 2, hr: 1, image: 2, hardbreak: 1, html: 2,
  bullet_list: 1, ordered_list: 1, list_item: 1, table: 2, table_header_row: 1, table_row: 1, table_header: 1, table_cell: 1,
  footnote_definition: 4, footnote_reference: 2,
  alert: 4, front_matter: 7, math_block: 7, mermaid: 7, html_block: 9,
};
/** A node type not in the table above (none today) is counted generously. */
const UNKNOWN_WEIGHT = 10;
/** A soft line break is drawn as a span holding a space (Milkdown's inline hardbreak): two nodes (R120). */
const SOFT_BREAK_WEIGHT = 2;
/**
 * A previewed raw HTML block draws the preview box in place of the plain note (one node fewer than the note and its
 * text); counted as 2 more, which also covers part of what an opened disclosure draws.
 */
export const PREVIEW_EXTRA = 2;
/** One level and one node for a preview image or picture's placeholder link, reserved before any result arrives. */
export function hasPreviewImageWrapper(tag: string, parentTag: string): boolean {
  return tag === 'picture' || (tag === 'img' && parentTag !== 'picture');
}
/** What each column of a table adds to the weight, beyond its cells (see drawnWeight). */
export const TABLE_COLUMN_WEIGHT = 3;

/**
 * R120: the DOM levels each node type's view puts between its parent's content and its own content (for a leaf: down to
 * its deepest node). A table is table > tbody, a footnote definition dl > dd, an alert and a code block two elements;
 * the chips are counted to the text inside their source block (a raw HTML block to its opened disclosure; a preview's
 * own levels are checked when it is cleared, see htmlClearance).
 */
export const LEVELS: Readonly<Record<string, number>> = {
  table: 2, footnote_definition: 2, alert: 2, code_block: 2,
  image: 2, html: 2, footnote_reference: 2, hr: 1, hardbreak: 1,
  front_matter: 5, math_block: 5, mermaid: 5, html_block: 6,
};
const SOFT_BREAK_LEVELS = 2;
/** The levels a previewed raw HTML block puts above its preview's own elements: the chip, its body, the preview box. */
export const PREVIEW_LEVELS = 3;

const isSoftBreak = (node: PmNode) => node.type.name === 'hardbreak' && node.attrs.isInline === true;
/** An inline node other than text that ProseMirror treats as one unit (an image, a line break, inline HTML, a footnote reference). */
const isInlineAtom = (node: PmNode) => node.isAtom && !node.isText;

/** The DOM levels `node` adds below its parent's content, down to its own content or, for a leaf, its deepest node. */
function levelsOf(node: PmNode): number {
  if (node.isText) return 1 + node.marks.length;
  if (node.type.name === 'mermaid' && node.attrs.value === '') return LEVELS.mermaid! - 1;
  // R128: highlighting wraps a code block's text in a span, a level the plain block does not draw. Whether a block
  // will be highlighted is decided later (and off this thread), so every block that names a language counts it.
  if (node.type.name === 'code_block' && typeof node.attrs.language === 'string' && node.attrs.language !== '') return LEVELS.code_block! + 1;
  const own = isSoftBreak(node) ? SOFT_BREAK_LEVELS : (LEVELS[node.type.name] ?? 1);
  return node.isInline ? own + node.marks.length : own;
}

/**
 * R111/R120: what the page draws for this document, and how deep its DOM goes below the editor's root.
 *
 * Weight: every node at its view's weight; every mark on every inline node (text or not) as one more element; a soft
 * line break as two. ProseMirror adds a separator image before an inline atom that starts a textblock or follows
 * another inline atom; a trailing break to an empty textblock, to one whose last line is empty, and to one that ends in
 * an inline node other than text, where Chromium gets one more separator image. A table also weighs
 * `TABLE_COLUMN_WEIGHT` for each column of its widest row.
 *
 * Depth: in DOM levels (LEVELS), the document's children at level 1; marks nest, so each is a level.
 * Linear, iterative.
 */
export function drawnWeight(doc: PmNode): { weight: number; depth: number } {
  let weight = 0;
  let depth = 0;
  let diagrams = 0;
  // [node, the DOM level its children sit at]
  const stack: Array<[PmNode, number]> = [[doc, 1]];
  weight += DRAWN.doc!;
  while (stack.length > 0) {
    const [parent, level] = stack.pop()!;
    let afterAtom = parent.inlineContent; // ProseMirror's "buffer position": the start of a textblock, or just after an inline atom
    let widest = 0;
    parent.forEach((node) => {
      const deepest = level + levelsOf(node) - 1;
      if (node.isText) {
        weight += 1 + node.marks.length;
        afterAtom = false;
        if (deepest > depth) depth = deepest;
        return;
      }
      weight += isSoftBreak(node) ? SOFT_BREAK_WEIGHT : (DRAWN[node.type.name] ?? UNKNOWN_WEIGHT);
      if (node.type.name === 'mermaid') {
        // The source fallback is larger than the host, iframe and pending note. Its button and label add two nodes
        // after the automatic draw cap. An empty source draws no text node.
        if (++diagrams > MAX_AUTO_DIAGRAMS) weight += 2;
        if (node.attrs.value === '') weight -= 1;
      }
      if (node.isInline) {
        weight += node.marks.length;
        if (isInlineAtom(node)) {
          if (afterAtom) weight += 1;
          afterAtom = true;
        } else afterAtom = false;
      }
      if (node.childCount > widest) widest = node.childCount;
      if (node.isTextblock) {
        const last = node.lastChild;
        if (last === null || (last.type.name === 'hardbreak' && !isSoftBreak(last)) || (last.isText && (last.text ?? '').endsWith('\n'))) weight += 1;
        else if (!last.isText) weight += 2;
      }
      if (node.isLeaf || node.childCount === 0) {
        // an empty textblock still holds its trailing break, one level down
        const leaf = node.isLeaf ? deepest : deepest + 1;
        if (leaf > depth) depth = leaf;
      } else {
        if (deepest > depth) depth = deepest;
        stack.push([node, deepest + 1]);
      }
    });
    // Table layout resolves the width of every column, at a cost beyond the cells' elements: measured in Chromium, one row
    // of 16,665 columns took 0.76–1.5 s where 7,140 rows of 2 columns (about as many elements) took 0.23 s. The widest
    // row counts (R119: rows are normalized to the header's width, so this is defence in depth).
    if (parent.type.name === 'table') weight += TABLE_COLUMN_WEIGHT * widest;
  }
  return { weight, depth };
}

/**
 * The DOM level each raw HTML block's chip sits at, in document order (the order of htmlBlocksOf), counted as
 * drawnWeight counts depth. Linear, iterative.
 */
export function htmlBlockLevels(doc: PmNode): number[] {
  const out: number[] = [];
  const stack: Array<[PmNode, number]> = [[doc, 1]];
  while (stack.length > 0) {
    const [node, level] = stack.pop()!;
    if (node.type.name === 'html_block') { out.push(level); continue; }
    if (node.isTextblock || node.isLeaf) continue;
    const inner = node.type.name === 'doc' ? level : level + levelsOf(node);
    for (let i = node.childCount - 1; i >= 0; i--) stack.push([node.child(i), inner]);
  }
  return out;
}
