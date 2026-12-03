import type { NodeViewConstructor } from '@milkdown/kit/prose/view';
import { chip, sourceBlock } from './chip';

/** Front matter is shown as a chip with its text; saving copies the original bytes (see schema.ts). */
export const frontMatterView: NodeViewConstructor = (node) => {
  const { dom, body } = chip('front_matter', 'Front matter');
  body.append(sourceBlock(String(node.attrs.value)));
  return { dom, stopEvent: () => true, ignoreMutation: () => true };
};

/**
 * Block math is shown as written in a chip: its original source, `$` lines included, so text on the opening line is
 * visible too (R106). No math is drawn, so no math library ships.
 */
export const mathBlockView: NodeViewConstructor = (node) => {
  const { dom, body } = chip('math_block', 'Math (shown as written)');
  body.append(sourceBlock(String(node.attrs.source)));
  return { dom, stopEvent: () => true, ignoreMutation: () => true };
};
