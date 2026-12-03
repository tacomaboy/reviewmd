// The only way raw HTML from a document reaches the page (spec 9.1, rendering choke points). DOMPurify, one private
// instance, one configuration that is fixed when this module loads. There is no hook, no in-place mode and no argument
// that changes anything: `sanitizeHtml` takes the HTML and nothing else.
import createDOMPurify from 'dompurify';
import { EXTERNAL_REL } from './links';
import { isAllowedUrl } from './url';

export { isAllowedUrl };

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') {
    Object.values(o).forEach(deepFreeze);
    Object.freeze(o);
  }
  return o;
}

/** Exported so the settings can be checked; it is frozen, and DOMPurify copies it on every call. */
export const SANITIZE_CONFIG = deepFreeze({
  USE_PROFILES: { html: true },
  FORBID_ATTR: ['style', 'class', 'id'],
  FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'],
  RETURN_DOM_FRAGMENT: true,
  SANITIZE_NAMED_PROPS: true,
} as const);

// A private instance: the shared `DOMPurify` that other code could configure or hook is never used here.
const purify = createDOMPurify(window);

// Attributes that make the browser fetch something. A preview loads nothing (images are Task 17's, and go through their own path).
const LOADING_ATTRS = ['src', 'srcset', 'poster', 'background', 'data', 'ping', 'longdesc'];
// Attributes that hold an address; each must pass the same allow-list as Markdown links.
const URL_ATTRS = ['href', 'xlink:href', 'action', 'formaction', 'cite'];

/** Sanitizes untrusted HTML into a DocumentFragment of plain HTML elements. Scripts, handlers, styles, forms and foreign namespaces never survive. */
export function sanitizeHtml(html: string): DocumentFragment {
  // A DOM DOMPurify cannot work in would pass the HTML through untouched. Fail closed: show it as text.
  if (!purify.isSupported) {
    const text = document.createDocumentFragment();
    text.append(document.createTextNode(String(html)));
    return text;
  }
  const fragment = purify.sanitize(String(html), SANITIZE_CONFIG as never) as unknown as DocumentFragment;
  // Second pass with DOM calls only (no hooks into DOMPurify): addresses are re-checked against our own allow-list.
  for (const el of Array.from(fragment.querySelectorAll('*'))) {
    for (const name of LOADING_ATTRS) el.removeAttribute(name);
    for (const name of URL_ATTRS) {
      const v = el.getAttribute(name);
      if (v !== null && !isAllowedUrl(v, 'link')) el.removeAttribute(name);
    }
    if (el.localName === 'a' && el.hasAttribute('href')) {
      const href = el.getAttribute('href')!;
      if (href.startsWith('#')) {
        // Nothing in a preview may change the address bar.
        el.removeAttribute('href');
      } else {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', EXTERNAL_REL);
      }
    } else {
      el.removeAttribute('target');
    }
  }
  return fragment;
}
