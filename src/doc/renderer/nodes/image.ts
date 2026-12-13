import type { NodeViewConstructor } from '@milkdown/kit/prose/view';
import { isImageAddress, type ImageSlots } from '../../images';
import { classifyHref, EXTERNAL_REL } from '../../links';

export function imagePlaceholderText(alt: string): string {
  return alt === '' ? 'Image not shown' : `Image not shown: ${alt}`;
}

export function isImagePlaceholderHref(href: string): boolean {
  return classifyHref(href) === 'external' && /^https?:\/\//i.test(href);
}

/** A placeholder opens the original or its GitHub page, in a new tab and only on click. */
export function setImagePlaceholderLink(link: HTMLAnchorElement, href: string): boolean {
  if (!isImagePlaceholderHref(href)) return false;
  link.setAttribute('href', href);
  link.setAttribute('target', '_blank');
  link.setAttribute('rel', EXTERNAL_REL);
  link.setAttribute('title', 'Opens the image in a new tab');
  return true;
}

/**
 * A Markdown image (Task 17). Always exactly two DOM nodes (weights.ts counts an image as 2): an `a` wrapper and one
 * child. Until the loader has an answer the child is the description as text; then it is an img whose address is one the
 * loader made (a `blob:`, a sanitized SVG `data:` or a camo address, checked again here), or the description stays and
 * the wrapper becomes a link that opens the original in a new tab when clicked (none inside a link, or where there is
 * nothing to open). An img whose address then fails to load becomes that placeholder, linked to what the loader named
 * (F-43). The document's own address is never put in the DOM. Without a loader nothing is fetched.
 */
export function imageView(slots?: ImageSlots): NodeViewConstructor {
  return (node) => {
    const dom = document.createElement('a');
    dom.className = 'rmd-image';
    dom.setAttribute('data-node', 'image');
    const alt = String(node.attrs.alt || '');
    const title = String(node.attrs.title || '');
    const label = document.createTextNode(alt === '' ? 'Image' : `Image: ${alt}`);
    dom.append(label);
    const inLink = node.marks.some((m) => m.type.name === 'link');
    const placeholder = (href: string | null | undefined) => {
      label.data = imagePlaceholderText(alt);
      if (label.parentNode !== dom) dom.replaceChildren(label);
      if (!inLink && typeof href === 'string') setImagePlaceholderLink(dom, href);
    };
    const stopWatching = slots?.watch(dom, String(node.attrs.src), (r) => {
      if (r.kind !== 'placeholder' && isImageAddress(r.url)) {
        const img = document.createElement('img');
        img.setAttribute('alt', alt);
        if (title !== '') img.setAttribute('title', title);
        // F-43: camo (or the browser) can still fail to deliver it; then it is the placeholder, with the loader's link.
        img.addEventListener('error', () => placeholder(r.href), { once: true });
        img.setAttribute('src', r.url);
        dom.replaceChildren(img);
        return;
      }
      placeholder(r.kind === 'placeholder' ? r.href : null);
    }, { key: node, index: 0 });
    return { dom, ignoreMutation: () => true, destroy: () => stopWatching?.() };
  };
}
