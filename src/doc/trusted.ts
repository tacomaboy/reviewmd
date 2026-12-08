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
 * makes no script and no script address, and nothing it returns is ever given to a sink that draws.
 */
export const INERT_POLICY = 'reviewmd-inert';
let inert: HtmlPolicy | null = null;

/** `html` for DOMParser, for the sanitizer's text check only (see INERT_POLICY). */
export function inertHtml(html: string): unknown {
  const api = (globalThis as { trustedTypes?: TrustedTypesApi }).trustedTypes;
  if (api === undefined) return html;
  inert ??= api.createPolicy(INERT_POLICY, { createHTML: (input: string) => input });
  return inert.createHTML(html);
}
