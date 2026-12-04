// The only way raw HTML from a document reaches the page (spec 9.1, rendering choke points). DOMPurify, one private
// instance, one configuration that is fixed when this module loads. There is no hook, no in-place mode and no argument
// that changes the configuration: `sanitizeHtml` takes the HTML and, optionally, the file it came from (only so that
// relative links can be pointed at GitHub, exactly as Markdown links are).
import createDOMPurify from 'dompurify';
import { classifyHref, EXTERNAL_REL, githubBlobUrl, type LinkContext } from './links';
import { isAllowedUrl } from './url';

export { isAllowedUrl };

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') {
    Object.values(o).forEach(deepFreeze);
    Object.freeze(o);
  }
  return o;
}

/**
 * Exported so the settings can be checked; it is frozen, and DOMPurify copies it on every call. R110: previews draw only
 * what GitHub draws for the same file: these tags and attributes and nothing else (narrower than the spec's HTML profile).
 * Every address is then checked again below. The text of anything not drawn stays visible (KEEP_CONTENT), except inside
 * script and style, which GitHub drops too.
 */
export const SANITIZE_CONFIG = deepFreeze({
  ALLOWED_TAGS: [
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'b', 'i', 'strong', 'em', 'a', 'pre', 'code', 'img', 'picture', 'source', 'tt', 'div', 'span', 'ins',
    'del', 'sup', 'sub', 's', 'strike', 'ol', 'ul', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'blockquote', 'q', 'kbd',
    'samp', 'var', 'details', 'summary', 'figure', 'figcaption', 'abbr', 'bdo', 'cite', 'dfn', 'mark', 'small', 'time', 'wbr', 'ruby', 'rt', 'rp',
  ],
  ALLOWED_ATTR: [
    'href', 'src', 'srcset', 'media', 'alt', 'title', 'width', 'height', 'align', 'valign', 'colspan', 'rowspan', 'scope', 'headers', 'start', 'reversed', 'open',
    'cite', 'datetime', 'lang',
  ],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  KEEP_CONTENT: true,
  FORBID_CONTENTS: ['script', 'style'],
  // The spec's forbids, kept as a second line (R110: "the spec's forbids stay implied").
  // R97: the brief's list, plus what lets a preview navigate the app tab (image maps) or paint over the page (dialog, popover).
  // R106: attributes that hide text GitHub shows (GitHub strips them). N10: command/commandfor, and template (its inert
  // content is out of the second pass's reach).
  FORBID_ATTR: ['style', 'class', 'id', 'usemap', 'popover', 'popovertarget', 'popovertargetaction', 'hidden', 'color', 'bgcolor', 'face', 'size', 'command', 'commandfor'],
  FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'map', 'area', 'dialog', 'template'],
  RETURN_DOM_FRAGMENT: true,
  SANITIZE_NAMED_PROPS: true,
} as const);

// A private instance: the shared `DOMPurify` that other code could configure or hook is never used here.
const purify = createDOMPurify(window);

// Attributes that make the browser fetch something. A preview loads nothing (images are Task 17's, and go through their own path).
const LOADING_ATTRS = ['src', 'srcset', 'poster', 'background', 'data', 'ping', 'longdesc'];
// Attributes that navigate when followed (R97). `ping` is in LOADING_ATTRS, so it is always removed.
const NAV_ATTRS = ['href', 'xlink:href', 'action', 'formaction'];
// Attributes that only hold an address (nothing follows them); each must still pass the link allow-list.
const URL_ATTRS = ['cite'];

/**
 * Where a navigating address in a preview may go, or null to remove it. Same rules as Markdown links: no `#` (the app's
 * router lives in the hash), relative paths open the file on GitHub at the PR's head commit (clamped inside the repo) or
 * are removed without a context, and absolute addresses must pass the allow-list.
 */
function navTarget(value: string, links: LinkContext | undefined): string | null {
  const kind = classifyHref(value);
  if (kind === 'external') return value;
  if (kind === 'relative') return links ? githubBlobUrl(links, value) : null;
  return null; // refused, or a fragment
}

const isLinkContext = (x: unknown): x is LinkContext => {
  const o = x as Record<string, unknown> | null;
  return !!o && typeof o === 'object' && ['owner', 'repo', 'headOid', 'path'].every((k) => typeof o[k] === 'string' && Object.prototype.hasOwnProperty.call(o, k));
};

/**
 * Sanitizes untrusted HTML into a DocumentFragment of the allowed elements (R110). Scripts, handlers, styles, forms and
 * foreign namespaces never survive, and nothing left in it can change the app's address. `links` (the file the HTML is
 * in) only decides where relative links point; it never reaches DOMPurify. Null when DOMPurify gives no fragment (a
 * frameset document has no body): the caller shows the source instead. It never throws for any input.
 */
export function sanitizeHtml(html: string, links?: LinkContext): DocumentFragment | null {
  const ctx = isLinkContext(links) ? { owner: links.owner, repo: links.repo, headOid: links.headOid, path: links.path } : undefined;
  // A DOM DOMPurify cannot work in would pass the HTML through untouched. Fail closed: show it as text.
  if (!purify.isSupported) {
    const text = document.createDocumentFragment();
    text.append(document.createTextNode(String(html)));
    return text;
  }
  let fragment: unknown;
  try {
    fragment = purify.sanitize(String(html), SANITIZE_CONFIG as never);
  } catch {
    return null;
  }
  // parse5-gate #4, drops #5: a frameset document has no body, and DOMPurify then returns null.
  if (typeof fragment !== 'object' || fragment === null || (fragment as Node).nodeType !== 11 /* DOCUMENT_FRAGMENT_NODE */) return null;
  const clean = fragment as DocumentFragment;
  // Second pass with DOM calls only (no hooks into DOMPurify): addresses are re-checked against our own allow-list.
  for (const el of Array.from(clean.querySelectorAll('*'))) {
    for (const name of LOADING_ATTRS) el.removeAttribute(name);
    // N3: the page reads data-* attributes (data-fragment, data-role, data-node); a preview keeps none.
    for (const a of Array.from(el.attributes)) if (a.name.startsWith('data-')) el.removeAttribute(a.name);
    for (const name of URL_ATTRS) {
      const v = el.getAttribute(name);
      if (v !== null && !isAllowedUrl(v, 'link')) el.removeAttribute(name);
    }
    // Every element that keeps a navigating address gets the link rule, whatever its tag (R97).
    let navigates = false;
    for (const name of NAV_ATTRS) {
      const v = el.getAttribute(name);
      if (v === null) continue;
      const target = navTarget(v, ctx);
      if (target === null) el.removeAttribute(name);
      else {
        el.setAttribute(name, target);
        navigates = true;
      }
    }
    if (navigates) {
      // A new tab, never this one: nothing in a preview may change the address bar.
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', EXTERNAL_REL);
    } else {
      el.removeAttribute('target');
    }
  }
  return clean;
}
