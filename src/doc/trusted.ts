import createDOMPurify from 'dompurify';
import { attributesOf, firstChildOf, localNameOf, namespaceOf, nextSiblingOf, nodeTypeOf, nodeValueOf } from './dom-read';

// Trusted Types (R91): the page's policy (report-only now, enforced before launch) allows a `reviewmd-worker` policy whose
// only job is the parse Worker's script address. Creating a Worker from a URL string is a script sink, so the address goes
// through this policy, which hands out exactly one kind of file: this origin's /assets/parse-worker*.js (and, only in a dev
// build, the dev server's /src/doc/parse-worker.ts). Anything else throws.
type Policy = { createScriptURL(input: string): unknown };
type HtmlPolicy = { createHTML(input: string): unknown };
type TrustedTypesApi = {
  createPolicy(name: string, rules: { createScriptURL(input: string): string }): Policy;
  createPolicy(name: string, rules: { createHTML(input: string): string }): HtmlPolicy;
};

export const WORKER_POLICY = 'reviewmd-worker';

const BUILT = /^\/assets\/parse-worker[A-Za-z0-9_-]*\.js$/;
const DEV = /^\/src\/doc\/parse-worker\.ts(\?worker_file&type=module)?$/;

/**
 * True for this origin's `/assets/parse-worker….js` (letters, digits, `_` and `-` only between the prefix and `.js`: no
 * `.map`, query, fragment, `..` or `//`), written as a path or as `origin + path`; plus the dev server's file when `dev`.
 */
export function isAllowedWorkerUrl(input: string, origin: string, dev: boolean): boolean {
  if (typeof input !== 'string' || typeof origin !== 'string' || origin === '' || origin === 'null') return false;
  const path = input.startsWith(`${origin}/`) ? input.slice(origin.length) : input;
  return BUILT.test(path) || (dev && DEV.test(path));
}

let policy: Policy | null = null;

function check(input: string): string {
  const origin = (globalThis as { location?: { origin?: string } }).location?.origin ?? '';
  if (!isAllowedWorkerUrl(input, origin, import.meta.env.DEV === true)) throw new TypeError('Refused script address');
  return input;
}

/** The parse Worker's script address, checked (and, where the browser has Trusted Types, as a TrustedScriptURL). */
export function workerScriptUrl(path: string): unknown {
  const api = (globalThis as { trustedTypes?: TrustedTypesApi }).trustedTypes;
  if (api === undefined) return check(path);
  policy ??= api.createPolicy(WORKER_POLICY, { createScriptURL: check });
  return policy.createScriptURL(path);
}

/**
 * R117: a second policy, `reviewmd-inert`, for one use only: the sanitizer's text check parses a block a second time
 * with DOMParser, into a document that is never put in the page, runs no script and loads nothing, and reads only its
 * text. DOMParser takes a TrustedHTML where Trusted Types are enforced, so the string goes through this policy. It
 * makes no script and no script address.
 *
 * R128: the policy's createHTML hands back its input unchanged, so a TrustedHTML it made would be accepted by every
 * HTML sink once Trusted Types are enforced. Neither the policy nor anything it makes leaves this module: the one
 * DOMParser call is here, and what is exported is the parsed, inert document. ESLint refuses createPolicy and
 * createHTML everywhere else under src/ (eslint.config.js).
 */
export const INERT_POLICY = 'reviewmd-inert';
let inert: HtmlPolicy | null = null;

/**
 * `html` parsed into a document of its own: never in the page, scripting off, nothing loaded. For the sanitizer's text
 * check only (sanitize.ts reads the text and the titles of its body, and nothing of it is ever drawn).
 */
function inertPolicy(): HtmlPolicy | null {
  const api = (globalThis as { trustedTypes?: TrustedTypesApi }).trustedTypes;
  if (api === undefined) return null;
  inert ??= api.createPolicy(INERT_POLICY, { createHTML: (text: string) => text });
  return inert;
}

export function inertDocument(html: string): Document {
  const policy = inertPolicy();
  const input: unknown = policy === null ? html : policy.createHTML(html);
  // eslint-disable-next-line no-restricted-syntax -- R117: the sanitizer's own second, inert parse; only text is read from it, nothing of it is drawn
  return new DOMParser().parseFromString(input as string, 'text/html');
}

/**
 * Task 17: the SVG sanitizer, a DOMPurify instance of its own (the preview sanitizer's single configuration stays
 * untouched) with DOMPurify's SVG profile. Left to itself a second instance would create a second `dompurify` policy:
 * a duplicate name, which Trusted Types refuse when enforced (and report now). So it is handed the inert policy above
 * (TRUSTED_TYPES_POLICY), which is why it lives here: the policy still never leaves this module, and what comes out is
 * a string of XML text, never a TrustedHTML.
 */
const SVG_NS = 'http://www.w3.org/2000/svg';
const XML_ERROR_NS = 'http://www.mozilla.org/newlayout/xml/parsererror.xml';
const SVG_TAG_ATTRS = 256;
const SVG_CONFIG = Object.freeze({
  USE_PROFILES: Object.freeze({ svg: true, svgFilters: true }),
  RETURN_DOM: true,
  // Nothing in an image may name or reach the page; an SVG drawn as an image runs no script and loads nothing anyway.
  // <style> stays (design tools colour shapes with classes); in an image it can load nothing.
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  FORBID_TAGS: Object.freeze(['foreignObject', 'script']),
  // R228: DOMPurify imports the SVG into a `body` of its own and walks from there. A root its profile does not allow is
  // deep-cloned (KEEP_CONTENT) into `<html>` before it is dropped, which puts a copy of the unsanitized SVG into a
  // document under the page's inherited policy. Allowing `body` keeps the root; the loop below reads only its children.
  // A `body` inside the SVG is still removed: its namespace check fails under an SVG parent.
  ADD_TAGS: Object.freeze(['body']),
});
let svgPurify: ReturnType<typeof createDOMPurify> | null = null;

/**
 * Parse SVG as inert XML, pass its root to DOMPurify's SVG profile, and serialize the sanitized SVG as XML.
 * The sanitizer's default case-folded allowlist matches mixed-case SVG names without changing their spelling.
 * Null unless the result is exactly one SVG root. The tree is read through prototype getters. Never throws.
 */
export function sanitizeSvgMarkup(svg: string): string | null {
  try {
    // XML matches image decoding and avoids HTML tree recovery. Refuse DTDs before parsing to bound entity expansion.
    if (svg.includes('<!DOCTYPE')) return null;
    const policy = inertPolicy();
    const input = policy === null ? svg : policy.createHTML(svg);
    // eslint-disable-next-line no-restricted-syntax -- Task 17: inert XML, sanitized below before any output leaves this module
    const parsed = new DOMParser().parseFromString(input as string, 'image/svg+xml');
    const svgRoot = parsed.documentElement;
    if (svgRoot === null || localNameOf(svgRoot) !== 'svg' || namespaceOf(svgRoot) !== SVG_NS
      || parsed.getElementsByTagNameNS(XML_ERROR_NS, 'parsererror').length !== 0) return null;

    if (svgPurify === null) {
      svgPurify = createDOMPurify(window);
      // Check the parsed nodes before DOMPurify removes attributes one by one (quadratic per element).
      svgPurify.addHook('beforeSanitizeAttributes', (node) => {
        if (nodeTypeOf(node) === 1 && attributesOf(node).length > SVG_TAG_ATTRS) throw new RangeError('Too many SVG attributes');
      });
    }
    if (!svgPurify.isSupported) return null;
    const body = svgPurify.sanitize(svgRoot, { ...SVG_CONFIG, TRUSTED_TYPES_POLICY: policy as never } as never) as unknown as Node;
    let root: Element | null = null;
    for (let c = firstChildOf(body); c !== null; c = nextSiblingOf(c)) {
      const type = nodeTypeOf(c);
      if (type === 8 /* COMMENT_NODE */) continue;
      if (type === 3 /* TEXT_NODE */ && /^\s*$/.test(nodeValueOf(c) ?? '')) continue;
      if (type !== 1 || root !== null) return null;
      root = c as Element;
    }
    if (root === null || localNameOf(root) !== 'svg' || namespaceOf(root) !== SVG_NS) return null;
    return new XMLSerializer().serializeToString(root);
  } catch {
    return null;
  }
}
