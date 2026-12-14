import type { Node as PmNode } from '@milkdown/kit/prose/model';
import type { NodeViewConstructor } from '@milkdown/kit/prose/view';
import { HTML_BLOCK_CHARS, HTML_SANITIZE_BUDGET_MS } from '../../guard-protocol';
import type { LinkContext } from '../../links';
import { firstChildOf, localNameOf, nextSiblingOf, nodeTypeOf, parentOf } from '../../dom-read';
import { isImageAddress, type ImageSlots } from '../../images';
import { previewImages, sanitizeHtml } from '../../sanitize';
import { chip, sourceBlock } from './chip';
import { isImagePlaceholderHref, setImagePlaceholderLink } from './image';

/**
 * The closed "Show the HTML" disclosure (R118). The block's source is not in the page until it is opened, so it costs
 * no layout unless the reader asks; opened, it shows at most the first 20,000 characters, then says where the rest is.
 */
function sourceDisclosure(value: string): HTMLElement {
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Show the HTML';
  details.append(summary);
  let drawn = false;
  details.addEventListener('toggle', () => {
    if (drawn || !details.open) return;
    drawn = true;
    details.append(sourceBlock(value.length > HTML_BLOCK_CHARS ? value.slice(0, HTML_BLOCK_CHARS) : value));
    if (value.length > HTML_BLOCK_CHARS) {
      const cut = document.createElement('p');
      cut.className = 'muted';
      cut.setAttribute('data-role', 'html-source-cut');
      cut.textContent = 'Only the first 20,000 characters are shown here. The full text is in the Source view.';
      details.append(cut);
    }
  });
  return details;
}

/** The first img in a picture is the observation target for its sources. */
function pictureImg(picture: Element): Element | null {
  for (let c = firstChildOf(picture); c !== null; c = nextSiblingOf(c)) if (nodeTypeOf(c) === 1 && localNameOf(c as Element) === 'img') return c as Element;
  return null;
}

type PreviewImage = {
  element: Element;
  img: Element | null;
  wrapper: HTMLElement;
  pending: number;
  imgLoaded: boolean | null;
  variantLoaded: boolean;
  fallback: { href: string; order: number } | null;
  /** F-43: where a loaded address's placeholder leads (img originals first), if the browser still fails to load it. */
  loadedFallback: { href: string; order: number } | null;
  watchingErrors: boolean;
};

function wrapPreviewImage(element: Element, img: Element | null): PreviewImage {
  const wrapper = document.createElement('span');
  element.replaceWith(wrapper);
  wrapper.append(element);
  return { element, img, wrapper, pending: 0, imgLoaded: null, variantLoaded: false, fallback: null, loadedFallback: null, watchingErrors: false };
}

/**
 * F-43: a loaded address can still fail in the browser (camo answers 404). The image then shows what a placeholder shows:
 * its description, with no address left on it or its sources, inside a link to the original. The listener is on the
 * img, which reports the failure of whichever address it chose.
 */
function watchPreviewErrors(image: PreviewImage): void {
  const { img, element } = image;
  if (image.watchingErrors || img === null) return;
  image.watchingErrors = true;
  img.addEventListener('error', () => {
    img.removeAttribute('src');
    if (element !== img) for (const source of element.querySelectorAll('source')) source.removeAttribute('srcset');
    const best = [image.loadedFallback, image.fallback].filter((f) => f !== null).sort((a, b) => a.order - b.order)[0];
    if (best !== undefined) linkPreviewPlaceholder(image, best.href);
  }, { once: true });
}

function linkPreviewPlaceholder(image: PreviewImage, href: string): void {
  const { element, img, wrapper } = image;
  // Preserve an enclosing link. A malformed picture can also contain a link of its own.
  if (wrapper.closest('a') !== null || wrapper.querySelector('a') !== null) return;
  const link = document.createElement('a');
  if (!setImagePlaceholderLink(link, href)) return;
  if (!img?.getAttribute('alt')) link.setAttribute('aria-label', 'Image not shown');
  wrapper.replaceWith(link);
  link.append(element);
}

/**
 * The Worker reserves a wrapper around each standalone img and picture. A placeholder changes that wrapper to a link
 * without changing the weight or depth. Picture variants share a wrapper so sources and their img stay together.
 */
function loadPreviewImages(box: HTMLElement, addresses: ReadonlyArray<string | null>, images: ImageSlots | undefined, key: object, stops: Array<() => void>): void {
  const pictures = new Map<Node, PreviewImage>();
  const requests: Array<{ el: Element; target: Element; src: string; index: number; image: PreviewImage; isSource: boolean }> = [];
  let index = 0;
  for (const el of box.querySelectorAll('picture, img, source')) {
    const name = localNameOf(el);
    if (name === 'picture') {
      pictures.set(el, wrapPreviewImage(el, pictureImg(el)));
      continue;
    }
    const i = index++; // addresses only include img and source, in document order
    const src = addresses[i];
    const picture = pictures.get(parentOf(el) ?? box);
    const isSource = name === 'source';
    const image = picture ?? (isSource ? undefined : wrapPreviewImage(el, el));
    const target = isSource ? image?.img : el;
    if (images === undefined || src == null || image === undefined || target == null) continue;
    image.pending++;
    requests.push({ el, target, src, index: i, image, isSource });
  }
  // Count every candidate before watch can answer synchronously for over-cap slots.
  if (images === undefined) return;
  for (const { el, target, src, index, image, isSource } of requests) {
    const stop = images.watch(target, src, (r) => {
      const loaded = r.kind !== 'placeholder' && isImageAddress(r.url);
      if (el === image.img) image.imgLoaded = loaded;
      else if (loaded) image.variantLoaded = true;
      // Prefer img originals over sources, in document order within each group.
      const order = isSource ? addresses.length + index : index;
      if (loaded) {
        if (typeof r.href === 'string' && isImagePlaceholderHref(r.href)
          && (image.loadedFallback === null || order < image.loadedFallback.order)) image.loadedFallback = { href: r.href, order };
        watchPreviewErrors(image);
        el.setAttribute(isSource ? 'srcset' : 'src', r.url);
      } else if (r.kind === 'placeholder' && r.href !== null && isImagePlaceholderHref(r.href)) {
        if (image.fallback === null || order < image.fallback.order) image.fallback = { href: r.href, order };
      }
      if (--image.pending === 0 && !(image.imgLoaded ?? image.variantLoaded) && image.fallback !== null) {
        linkPreviewPlaceholder(image, image.fallback.href);
      }
    }, { key, index });
    if (stop !== undefined) stops.push(stop);
  }
}

/**
 * A raw HTML block: a labelled chip with a sanitized preview, or a plain note when there is none, and the original text
 * behind a closed disclosure either way (R118: GitHub never draws a block's source, so neither does the page until it
 * is asked). One factory per document (R103, R110): a block is previewed only if the parse Worker cleared it
 * (`previewable`) and the page has spent less than 300 ms on this document's previews so far, counting sanitizing (its
 * text check included, R117), copying and appending together. If anything in the preview fails, or the preview would
 * lose text, there is no preview.
 */
export function htmlBlockView(
  links: LinkContext | undefined, previewable: (node: PmNode) => boolean, now: () => number = () => performance.now(), images?: ImageSlots,
): NodeViewConstructor {
  let spent = 0;
  // The document never changes (read-only), so a node drawn again keeps the answer, and the clean copy, it got the first time.
  const decided = new WeakMap<PmNode, DocumentFragment | null>();
  return (node) => {
    const value = String(node.attrs.value);
    const { dom, body } = chip('html_block', 'Raw HTML (a safe preview; your text is kept as written)');
    const stops: Array<() => void> = [];
    const destroy = () => { for (const stop of stops.splice(0)) stop(); };
    let box: HTMLElement | null = null;
    try {
      const known = decided.get(node);
      const t0 = known === undefined && previewable(node) && spent < HTML_SANITIZE_BUDGET_MS ? now() : null;
      const clean = known !== undefined ? known : t0 !== null ? sanitizeHtml(value, links) : null;
      if (clean !== null) {
        box = document.createElement('div');
        box.setAttribute('data-role', 'html-preview');
        box.append(clean.cloneNode(true)); // a sanitized DocumentFragment: copied and appended with DOM calls, never written as a string
        loadPreviewImages(box, previewImages(clean), images, node, stops);
      }
      if (t0 !== null) spent += now() - t0;
      if (known === undefined) decided.set(node, clean);
    } catch {
      destroy();
      box = null;
      decided.set(node, null);
    }
    if (box !== null) body.append(box, sourceDisclosure(value));
    else {
      const note = document.createElement('p');
      note.className = 'muted';
      note.setAttribute('data-role', 'html-too-complex');
      note.textContent = 'Too complex to preview.';
      body.append(note, sourceDisclosure(value));
    }
    return { dom, stopEvent: () => true, ignoreMutation: () => true, destroy };
  };
}
