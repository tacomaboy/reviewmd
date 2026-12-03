import { CATALOG, validateRequest } from '../shared/gateway/catalog';
import { gwError } from '../shared/gateway/errors';
import { createExecutor } from '../shared/gateway/execute';
import { WriteLimiter } from '../shared/gateway/limiter';
import type { GatewayError, OpRequest } from '../shared/gateway/types';
import type { Env } from './config';
import { COOKIE_SESSION, readCookies, type SessionPayload } from './cookies';
import { checkApiRequest } from './guards';
import { apiError, withApiHeaders } from './headers';
import { parseSessionPayload } from './payloads';
import { loadKeyRing, unseal } from './seal';
import { USER_AGENT } from './version';

export const MAX_REQUEST_BYTES = 262_144;
const GITHUB_TIMEOUT_MS = 15_000;

export interface ProxyDeps {
  fetch: typeof fetch;
  now: () => number;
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

  const expired = () => fault(401, gwError('token_expired'), requestId);
  const ring = await loadKeyRing(env);
  if (!ring) return apiError(503, 'unavailable', 'Sign-in is not available right now.', requestId);
  const cookies = readCookies(req);
  const raw = cookies === 'duplicate' ? undefined : cookies.get(COOKIE_SESSION);
  if (!raw) return expired();
  const access: SessionPayload | null = parseSessionPayload(await unseal<unknown>(ring, 'session', COOKIE_SESSION, raw));
  if (!access || deps.now() >= access.exp) return expired();

  if (!(await env.PROXY_LIMITER.limit({ key: String(access.uid) })).success) {
    return fault(429, gwError('rate_limited'), requestId);
  }
  if (spec.write && !(await env.WRITE_LIMITER.limit({ key: access.sid })).success) {
    return fault(429, gwError('write_cap'), requestId);
  }

  // One executor per request: the Worker keeps no state between requests.
  const exec = createExecutor({
    fetch: (input, init) => deps.fetch(input, { ...init, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) }),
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
      const res = withApiHeaders(new Response(r.response.body, { status: 200 }));
      res.headers.set('X-RMD-Raw', '1');
      return res;
    }
    const r = await exec.call(opReq);
    return r.ok ? Response.json({ ...r, requestId }) : failed(r.error);
  } catch {
    return fault(200, gwError('upstream'), requestId);
  }
}
