import { CATALOG, validateRequest } from '../shared/gateway/catalog';
import { gwError } from '../shared/gateway/errors';
import { createExecutor } from '../shared/gateway/execute';
import { WriteLimiter } from '../shared/gateway/limiter';
import type { GatewayError, OpRequest } from '../shared/gateway/types';
import { githubOriginsOk, type Env } from './config';
import { COOKIE_SESSION, readCookies, type SessionPayload } from './cookies';
import { checkApiRequest } from './guards';
import { apiError, MAX_LINK_CHARS } from './headers';
import { parseSessionPayload } from './payloads';
import { loadKeyRing, unseal } from './seal';
import { USER_AGENT } from './version';

export const MAX_REQUEST_BYTES = 262_144;
const GITHUB_TIMEOUT_MS = 15_000;
/** The limiter bindings' period in wrangler.jsonc, in seconds. */
export const RETRY_AFTER_SEC = 60;

export interface ProxyDeps {
  fetch: typeof fetch;
  now: () => number;
  /** Time allowed for GitHub to start answering (response headers). Defaults to 15 s. */
  timeoutMs?: number;
}
const defaultDeps: ProxyDeps = { fetch: (...a) => fetch(...a), now: () => Date.now() };

/** The proxy's own errors use the same envelope as an op failure, plus the request's id. */
function fault(status: number, error: GatewayError, requestId: string): Response {
  return Response.json({ ok: false, error, requestId }, { status });
}

/** Reads at most MAX_REQUEST_BYTES; null means over the cap. Never buffers more than the cap. */
async function readCapped(req: Request): Promise<string | null> {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REQUEST_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  return new TextDecoder().decode(all);
}

/**
 * POST /api/gh/op. `info.op` is filled in as soon as the op is known so the caller can log it
 * (op names are catalog constants; nothing else about the request is ever logged).
 */
export async function handleProxy(
  req: Request,
  env: Env,
  requestId: string,
  deps: ProxyDeps = defaultDeps,
  info: { op?: string } = {},
): Promise<Response> {
  const blocked = checkApiRequest(req, env, requestId);
  if (blocked) return blocked;
  if (req.method !== 'POST') return apiError(405, 'method_not_allowed', 'This request was not allowed.', requestId);

  const expired = () => fault(401, gwError('token_expired'), requestId);
  const signedOut = () => fault(401, gwError('signed_out'), requestId);
  const ring = await loadKeyRing(env);
  if (!ring) return apiError(503, 'unavailable', 'Sign-in is not available right now.', requestId);
  const cookies = readCookies(req);
  const raw = cookies === 'duplicate' ? undefined : cookies.get(COOKIE_SESSION);
  if (!raw) return signedOut();
  const access: SessionPayload | null = parseSessionPayload(await unseal<unknown>(ring, 'session', COOKIE_SESSION, raw));
  if (!access) return signedOut();
  // X-RMD-Uid: the account the tab was loaded for. The cookies are shared by every tab, and another tab may have signed in
  // as someone else since, so an op for any other account (or none named) is refused (F-6). This comes before the expiry
  // check, so such a tab is told it is signed out instead of being invited to refresh the other account's sign-in.
  if (req.headers.get('x-rmd-uid') !== String(access.uid)) return signedOut();
  if (deps.now() >= access.exp) return expired();

  if (!(await env.PROXY_LIMITER.limit({ key: String(access.uid) })).success) {
    return fault(429, gwError('rate_limited', { retryAfterSec: RETRY_AFTER_SEC }), requestId);
  }
  const invalid = (status: number) => fault(status, gwError('invalid'), requestId);
  const text = await readCapped(req);
  if (text === null) return invalid(413);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return invalid(400); }
  const v = validateRequest(parsed);
  if (!v.ok) return invalid(400);
  const opReq: OpRequest = v.req;
  info.op = opReq.op;
  const spec = CATALOG[opReq.op];

  if (spec.write && !(await env.WRITE_LIMITER.limit({ key: access.sid })).success) {
    return fault(429, gwError('write_cap', { retryAfterSec: RETRY_AFTER_SEC }), requestId);
  }

  // The token only ever goes to an https GitHub (or a loopback one in local dev).
  if (!githubOriginsOk(env)) return fault(200, gwError('upstream'), requestId);

  // One executor per request: the Worker keeps no state between requests.
  const exec = createExecutor({
    // The timeout bounds time-to-headers only: the timer is cleared once fetch settles, so a slow body is never cut.
    fetch: async (input, init) => {
      const timer = new AbortController();
      const t = setTimeout(() => timer.abort(), deps.timeoutMs ?? GITHUB_TIMEOUT_MS);
      const signal = init?.signal ? AbortSignal.any([init.signal, timer.signal]) : timer.signal;
      try {
        return await deps.fetch(input, { ...init, signal });
      } finally {
        clearTimeout(t);
      }
    },
    getToken: async () => access.at,
    apiOrigin: env.GITHUB_API_ORIGIN,
    userAgent: USER_AGENT,
    limiter: new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 20 }),
    appMode: true,
    now: deps.now,
  });

  const failed = (e: GatewayError): Response => {
    if (e.code === 'unauthorized') return expired();
    const status = e.code === 'write_cap' || e.code === 'rate_limited' ? 429 : e.code === 'invalid' ? 400 : 200;
    return fault(status, e, requestId);
  };

  try {
    if (spec.stream) {
      const r = await exec.callStream(opReq);
      if (!r.ok) return failed(r.error);
      // Only our own two headers: index.ts rebuilds every /api response's headers once (withApiHeaders), keeping these.
      // The app decodes the page itself, and listPrFiles' next page comes from Link: nothing else of GitHub's crosses over.
      const headers = new Headers({ 'X-RMD-Raw': '1' });
      const link = opReq.op === 'listPrFiles' ? r.response.headers.get('link') : null;
      if (link !== null && link.length <= MAX_LINK_CHARS) headers.set('Link', link);
      return new Response(r.response.body, { status: 200, headers });
    }
    const r = await exec.call(opReq);
    return r.ok ? Response.json({ ...r, requestId }) : failed(r.error);
  } catch {
    return fault(200, gwError('upstream'), requestId);
  }
}
