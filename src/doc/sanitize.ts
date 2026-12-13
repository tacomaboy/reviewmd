// The only way raw HTML from a document reaches the page (spec 9.1, rendering choke points). DOMPurify, one private
// instance, one configuration that is fixed when this module loads. There is no hook, no in-place mode and no argument
// that changes the configuration: `sanitizeHtml` takes the HTML and, optionally, the file it came from (only so that
// relative links can be pointed at GitHub, exactly as Markdown links are).
import createDOMPurify from 'dompurify';
import { classifyHref, EXTERNAL_REL, githubBlobUrl, type LinkContext } from './links';
import { attributeOf, firstChildOf, localNameOf, namespaceOf, nextSiblingOf, nodeTypeOf, nodeValueOf, parentOf } from './dom-read';
import { inertDocument } from './trusted';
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
 * script and style (R110). R117: FORCE_BODY keeps what the parser would put in <head> (a leading title, noframes) in
 * the body, and sanitizeHtml's text check catches every other way DOMPurify removes an element with its text.
 * `reversed` and `bdo` are not on the lists: GitHub drops both (bdo's text stays).
 * R228: `body` is listed only so DOMPurify keeps its own parse root. A root it does not allow is deep-cloned (KEEP_CONTENT)
 * into `<html>` before it is dropped: the clone's `<script>` and `<base>` reach Chromium's inherited policy (Trusted
 * Types and base-uri reports), and every call does the work twice. The root never reaches the output
 * (RETURN_DOM_FRAGMENT returns its children), the parser never makes a second `body` element, and a `<body>` tag's
 * attributes merge onto the root, where ALLOWED_ATTR filters them.
 */
export const SANITIZE_CONFIG = deepFreeze({
  ALLOWED_TAGS: [
    'body',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'b', 'i', 'strong', 'em', 'a', 'pre', 'code', 'img', 'picture', 'source', 'tt', 'div', 'span', 'ins',
    'del', 'sup', 'sub', 's', 'strike', 'ol', 'ul', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'blockquote', 'q', 'kbd',
    'samp', 'var', 'details', 'summary', 'figure', 'figcaption', 'abbr', 'cite', 'dfn', 'mark', 'small', 'time', 'wbr', 'ruby', 'rt', 'rp',
  ],
  ALLOWED_ATTR: [
    'href', 'src', 'srcset', 'media', 'alt', 'title', 'width', 'height', 'align', 'valign', 'colspan', 'rowspan', 'scope', 'headers', 'start', 'open',
    'cite', 'datetime', 'lang',
  ],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  KEEP_CONTENT: true,
  FORCE_BODY: true,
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

// Attributes that make the browser fetch something. A preview loads nothing by itself: an image's address is kept aside
// (previewImages) and the page sets src/srcset only to what the image loader made (Task 17).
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

/**
 * Task 17: each sanitized fragment's image addresses, outside the DOM, in the order of its `img, source` elements (a
 * copy of the fragment lines up the same way). Each element uses its first `srcset` candidate with descriptors dropped.
 * An img with no candidate uses its `src`. Null where there is no address or the image allow-list refuses it
 * (only http(s) and relative paths: never `data:` or `blob:`). The preview itself never carries the address: the page
 * sets src/srcset only to what the image loader made.
 */
const IMAGES = new WeakMap<DocumentFragment, ReadonlyArray<string | null>>();
export function previewImages(fragment: DocumentFragment): ReadonlyArray<string | null> {
  return IMAGES.get(fragment) ?? [];
}
const SRCSET_SPACE = /[ \t\n\f\r]/;

/** The first image candidate's address in a srcset, up to ASCII whitespace, with trailing commas dropped. */
function firstCandidate(srcset: string): string {
  let i = 0;
  while (i < srcset.length && (srcset[i] === ',' || SRCSET_SPACE.test(srcset[i]!))) i++;
  let j = i;
  while (j < srcset.length && !SRCSET_SPACE.test(srcset[j]!)) j++;
  while (j > i && srcset[j - 1] === ',') j--;
  return srcset.slice(i, j);
}
function imageAddress(el: Element): string | null {
  const set = attributeOf(el, 'srcset');
  const candidate = set === null ? '' : firstCandidate(set);
  const src = candidate || (localNameOf(el) === 'img' ? attributeOf(el, 'src') : null);
  return src !== null && isAllowedUrl(src, 'image') && !/^blob:/i.test(src) ? src : null;
}

const isLinkContext = (x: unknown): x is LinkContext => {
  const o = x as Record<string, unknown> | null;
  return !!o && typeof o === 'object' && ['owner', 'repo', 'headOid', 'path'].every((k) => typeof o[k] === 'string' && Object.prototype.hasOwnProperty.call(o, k));
};

/** R124: the attributes whose text the reader sees (a tooltip, an image's description). GitHub keeps both on every element it draws. */
const TEXT_ATTRS = ['title', 'alt'] as const;
const HTML_NS = 'http://www.w3.org/1999/xhtml';
// R228: `body` is DOMPurify's parse root, never drawn.
const DRAWN_TAGS: ReadonlySet<string> = new Set<string>(SANITIZE_CONFIG.ALLOWED_TAGS.filter((t) => t !== 'body'));
/** What a preview must show: its text exactly as written, and each title and description on an element that is drawn, in document order. */
type Expected = { text: string; attrs: string[] };
/** `el`'s title and description, as `name=value` entries. */
function textAttrsOf(el: Element, out: string[]): void {
  for (const name of TEXT_ATTRS) {
    const v = attributeOf(el, name);
    if (v !== null) out.push(`${name}=${v}`);
  }
}
/** What FORCE_BODY puts in front of the HTML (DOMPurify's own marker element), so both parses build the same tree. */
const BODY_MARKER = '<remove></remove>';

/**
 * R117: the text a preview of `html` must show: the text of the body the browser's parser builds from it (the same parse
 * DOMPurify starts from, into a document that is never drawn, runs nothing and loads nothing), leaving out comments and
 * everything inside script and style (R110). R124: the text is kept exactly as written, white space included (a space,
 * a line break or indentation that goes missing changes what a command or a code sample says), and with it the `title`
 * and `alt` of every element the preview draws, in document order. Null when there is no body (a frameset document) or
 * when the body holds a `template` anywhere: its content is not text the check can read, so such a block is never
 * previewed (the Worker never clears one either). Linear in the block.
 */
function expectedText(html: string): Expected | null {
  // R128: the parse (and the Trusted Types policy it needs) is in trusted.ts; only the inert document comes back.
  const doc = inertDocument(BODY_MARKER + html);
  const body = doc.body as HTMLElement | null;
  if (body === null || nodeTypeOf(body) !== 1 || localNameOf(body) !== 'body' || namespaceOf(body) !== HTML_NS) return null;
  const parts: string[] = [];
  const attrs: string[] = [];
  // Document order without a stack: down to the first child, else to the next sibling, else up until there is one.
  // Carried from Task 16: every read is a prototype getter (dom-read.ts). Read as properties, `<form><input
  // name="nodeType">` made the walk skip the form while DOMPurify dropped the same text, and the preview said less.
  let n: Node | null = body;
  while (n !== null) {
    let descend = false;
    const type = nodeTypeOf(n);
    if (type === 3 /* TEXT_NODE */) parts.push(nodeValueOf(n) ?? '');
    else if (type === 1 /* ELEMENT_NODE */) {
      const el = n as Element;
      const name = localNameOf(el);
      const ns = namespaceOf(el);
      // A template's content is not among its children, so its text cannot be compared: no preview (the Worker never clears one either).
      // Names compared lower-cased, in any namespace, as before (an SVG <script> or <style> holds no text either).
      const lower = name.toLowerCase();
      if (lower === 'template') return null;
      descend = !(lower === 'script' || lower === 'style');
      // Only what the preview draws: GitHub drops the other elements, attributes and all, and keeps their text.
      if (descend && n !== body && ns === HTML_NS && DRAWN_TAGS.has(name)) textAttrsOf(el, attrs);
    }
    const first: Node | null = descend ? firstChildOf(n) : null;
    if (first !== null) { n = first; continue; }
    while (n !== null && n !== body && nextSiblingOf(n) === null) n = parentOf(n);
    n = n === null || n === body ? null : nextSiblingOf(n);
  }
  return { text: parts.join(''), attrs };
}

/**
 * Sanitizes untrusted HTML into a DocumentFragment of the allowed elements (R110). Scripts, handlers, styles, forms and
 * foreign namespaces never survive, and nothing left in it can change the app's address. `links` (the file the HTML is
 * in) only decides where relative links point; it never reaches DOMPurify. Null when DOMPurify gives no fragment (a
 * frameset document has no body), and (R117) when the clean fragment does not hold all the text the HTML's body holds:
 * DOMPurify removes some elements with everything in them (an `is` attribute, elements left in a foreign namespace,
 * a clobbering form, raw-text elements), and a preview with a sentence missing is worse than none. R124: the two texts
 * are compared exactly, white space included, and so are the titles and descriptions GitHub keeps (DOMPurify removes an
 * attribute whose value holds `-->`, `]>` or a closing tag's name). The caller shows the source instead. It never throws
 * for any input.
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
  let expected: Expected | null;
  try {
    expected = expectedText(String(html));
    if (expected === null) return null;
    fragment = purify.sanitize(String(html), SANITIZE_CONFIG as never);
  } catch {
    return null;
  }
  // parse5-gate #4, drops #5: a frameset document has no body, and DOMPurify then returns null.
  if (typeof fragment !== 'object' || fragment === null || (fragment as Node).nodeType !== 11 /* DOCUMENT_FRAGMENT_NODE */) return null;
  const clean = fragment as DocumentFragment;
  // R117/R124, fail closed: any text the body held that the clean fragment does not (or the other way round), down to
  // one space, means no preview; so does a title or description that is missing or changed.
  if ((clean.textContent ?? '') !== expected.text) return null;
  const all = Array.from(clean.querySelectorAll('*'));
  const kept: string[] = [];
  for (const el of all) textAttrsOf(el, kept);
  if (kept.length !== expected.attrs.length) return null;
  for (let i = 0; i < kept.length; i++) if (kept[i] !== expected.attrs[i]) return null;
  // Second pass with DOM calls only (no hooks into DOMPurify): addresses are re-checked against our own allow-list.
  const images: Array<string | null> = [];
  for (const el of all) {
    const name = localNameOf(el);
    if (name === 'img' || name === 'source') images.push(imageAddress(el));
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
  IMAGES.set(clean, images);
  return clean;
}
