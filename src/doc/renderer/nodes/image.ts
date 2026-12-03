import type { NodeViewConstructor } from '@milkdown/kit/prose/view';

/**
 * Images are loaded by a later step (by content hash, through GitHub's image proxy). Until then an image is a placeholder
 * that keeps its validated address in `data-src` and loads nothing.
 */
export const imageView: NodeViewConstructor = (node) => {
  const dom = document.createElement('span');
  dom.className = 'rmd-image';
  dom.setAttribute('data-node', 'image');
  dom.setAttribute('data-src', String(node.attrs.src));
  const alt = String(node.attrs.alt || '');
  dom.textContent = alt === '' ? 'Image' : `Image: ${alt}`;
  return { dom, ignoreMutation: () => true };
};
