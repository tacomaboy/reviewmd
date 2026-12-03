import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { version } from '../package.json';
import type { Env } from './config';
import { COOKIE_SESSION, type SessionPayload } from './cookies';
import worker from './index';
import { handleProxy, type ProxyDeps } from './proxy';
import { loadKeyRing, seal } from './seal';

const APP = 'https://app.example';
const KEY = Buffer.alloc(32, 7).toString('base64url');
const NOW = 1_800_000_000_000;
const PR = { owner: 'acme', repo: 'docs', number: 7 };
const RID = '11111111-2222-3333-4444-555555555555';

type Call = { url: string; method: string; headers: Record<string, string>; body: string };
type Limit = (o: { key: string }) => Promise<{ success: boolean }>;

function makeEnv(over: Partial<Env> = {}): Env {
  return {
    SESSION_KEY: KEY,
    GITHUB_API_ORIGIN: 'https://api.gh.test',
    GITHUB_WEB_ORIGIN: 'https://gh.test',
    APP_ORIGIN: APP,
    VAULT_ORIGIN: 'https://vault.example',
    AUTH_LIMITER: { limit: async () => ({ success: true }) },
    PROXY_LIMITER: { limit: async () => ({ success: true }) },
    WRITE_LIMITER: { limit: async () => ({ success: true }) },
    ...over,
  };
}

const session = (over: Partial<SessionPayload> = {}): SessionPayload => ({
  at: 'tok-secret', exp: NOW + 3_600_000, uid: 42, login: 'octo', sid: 'sid-1', gen: 1, ...over,
});

async function cookie(payload: object = session()): Promise<string> {
  const ring = (await loadKeyRing(makeEnv()))!;
  return `${COOKIE_SESSION}=${await seal(ring, 'session', COOKIE_SESSION, payload)}`;
}

async function post(body: unknown, opts: { cookie?: string | null; headers?: Record<string, string>; raw?: BodyInit } = {}) {
  const c = opts.cookie === undefined ? await cookie() : opts.cookie;
  return new Request(`${APP}/api/gh/op?callback=evil&x=1`, {
    method: 'POST',
    headers: {
      Origin: APP, 'X-ReviewMD': '1', 'Content-Type': 'application/json',
      ...(c ? { Cookie: c } : {}),
      ...opts.headers,
    },
    body: opts.raw ?? JSON.stringify(body),
  });
}

function stub(respond: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const deps: ProxyDeps = {
    now: () => NOW,
    fetch: async (input, init) => {
      const req = new Request(input as string, init);
      const c = { url: req.url, method: req.method, headers: Object.fromEntries(req.headers), body: await req.text() };
      calls.push(c);
      return respond(c);
    },
  };
  return { deps, calls };
}

const gqlViewer = () =>
  new Response(JSON.stringify({ data: { viewer: { login: 'me', databaseId: 5, avatarUrl: 'u' } } }), { status: 200 });
const FILES = { op: 'listPrFiles', pr: PR, vars: { page: 1 } };
const VIEWER = { op: 'getViewer', pr: PR, vars: {} };
const WRITE = { op: 'discardReview', pr: PR, vars: { reviewId: 'PRR_abc' } };

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => { log = vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => log.mockRestore());

describe('request guards on /api/gh/op', () => {
  test('wrong Origin, missing X-ReviewMD or cross-site fetch metadata is 403 and never reaches GitHub', async () => {
    const { deps, calls } = stub(gqlViewer);
    for (const headers of <Record<string, string>[]>[{ Origin: 'https://evil.example' }, { 'X-ReviewMD': '2' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      const res = await handleProxy(await post(VIEWER, { headers }), makeEnv(), RID, deps);
      expect(res.status).toBe(403);
    }
    expect(calls).toHaveLength(0);
  });

  test('duplicate cookie names are 400', async () => {
    const { deps, calls } = stub(gqlViewer);
    const c = await cookie();
    const res = await handleProxy(await post(VIEWER, { cookie: `${c}; ${c}` }), makeEnv(), RID, deps);
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test('non-JSON content type is 415; a body over 256 KiB is 413 invalid; unparseable JSON is 400', async () => {
    const { deps, calls } = stub(gqlViewer);
    const env = makeEnv();
    expect((await handleProxy(await post(null, { headers: { 'Content-Type': 'text/plain' }, raw: '{}' }), env, RID, deps)).status).toBe(415);

    const big = await handleProxy(await post(null, { raw: JSON.stringify({ pad: 'x'.repeat(262_144) }) }), env, RID, deps);
    expect(big.status).toBe(413);
    expect(((await big.json()) as { error: { code: string } }).error.code).toBe('invalid');

    // No Content-Length header (chunked): the cap still holds while reading.
    const chunks = new ReadableStream<Uint8Array>({
      start(c) { for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(60_000).fill(120)); c.close(); },
    });
    const streamed = new Request(`${APP}/api/gh/op`, {
      method: 'POST', body: chunks, duplex: 'half',
      headers: { Origin: APP, 'X-ReviewMD': '1', 'Content-Type': 'application/json', Cookie: await cookie() },
    } as RequestInit);
    expect((await handleProxy(streamed, env, RID, deps)).status).toBe(413);

    expect((await handleProxy(await post(null, { raw: '{not json' }), env, RID, deps)).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test('only POST is allowed', async () => {
    const { deps } = stub(gqlViewer);
    const req = new Request(`${APP}/api/gh/op`, { method: 'GET', headers: { Origin: APP, 'X-ReviewMD': '1' } });
    expect((await handleProxy(req, makeEnv(), RID, deps)).status).toBe(405);
  });
});

describe('what reaches GitHub', () => {
  test('a client-supplied GraphQL document, extra field or unknown op is 400 invalid', async () => {
    const { deps, calls } = stub(gqlViewer);
    const env = makeEnv();
    for (const body of [
      { ...VIEWER, query: '{ viewer { login } }' },
      { op: 'getViewer', pr: PR, vars: { query: '{ x }' } },
      { op: 'runQuery', pr: PR, vars: {} },
      { op: '__proto__', pr: PR, vars: {} },
    ]) {
      const res = await handleProxy(await post(body), env, RID, deps);
      expect(res.status).toBe(400);
      const b = (await res.json()) as { ok: boolean; error: { code: string }; requestId: string };
      expect(b).toMatchObject({ ok: false, error: { code: 'invalid' }, requestId: RID });
    }
    expect(calls).toHaveLength(0);
  });

  test('a query param such as callback is never forwarded, and the client cannot add headers', async () => {
    const { deps, calls } = stub(() => new Response('[]', { status: 200 }));
    await handleProxy(await post(FILES, { headers: { 'X-Evil': '1', Authorization: 'Bearer client', Accept: 'text/html' } }), makeEnv(), RID, deps);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.gh.test/repos/acme/docs/pulls/7/files?per_page=100&page=1');
    expect(calls[0]!.url).not.toContain('callback');
    expect(calls[0]!.headers['x-evil']).toBeUndefined();
    expect(calls[0]!.headers['authorization']).toBe('Bearer tok-secret');
    expect(calls[0]!.headers['user-agent']).toBe(`ReviewMD/${version}`);
    expect(calls[0]!.headers['accept']).toBe('application/vnd.github+json');
  });
});

describe('responses', () => {
  test('a stream op returns the upstream body unread, with X-RMD-Raw: 1 and rebuilt headers', async () => {
    let upstreamBody: ReadableStream<Uint8Array> | null = null;
    let pulled = false;
    const { deps } = stub(() => {
      upstreamBody = new ReadableStream<Uint8Array>({
        pull(c) { pulled = true; c.enqueue(new TextEncoder().encode('[{"x":1}]')); c.close(); },
      }, { highWaterMark: 0 });
      return new Response(upstreamBody, {
        status: 200,
        headers: { 'content-type': 'text/html', 'access-control-allow-origin': '*', 'set-cookie': 'evil=1', 'x-ratelimit-remaining': '9' },
      });
    });
    const res = await handleProxy(await post(FILES), makeEnv(), RID, deps);
    expect(pulled).toBe(false); // the Worker did not read it
    expect(res.status).toBe(200);
    expect(res.headers.get('x-rmd-raw')).toBe('1');
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('content-disposition')).toBe('attachment');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('x-ratelimit-remaining')).toBeNull();
    expect(await res.text()).toBe('[{"x":1}]');
  });

  test('a non-stream op returns a JSON OpResult', async () => {
    const { deps, calls } = stub(gqlViewer);
    const res = await handleProxy(await post(VIEWER), makeEnv(), RID, deps);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-rmd-raw')).toBeNull();
    expect(await res.json()).toEqual({ ok: true, requestId: RID, data: { login: 'me', id: 5, avatarUrl: 'u' } });
    expect(JSON.parse(calls[0]!.body)).toMatchObject({ variables: {} });
    expect(calls[0]!.url).toBe('https://api.gh.test/graphql');
  });

  test('GitHub 401 on a stream op is 401 token_expired', async () => {
    const { deps } = stub(() => new Response('{"message":"Bad credentials secret-detail"}', { status: 401 }));
    const res = await handleProxy(await post(FILES), makeEnv(), RID, deps);
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ ok: false, error: { code: 'token_expired' }, requestId: RID });
    expect(text).not.toContain('secret-detail');
    expect(text).not.toContain('tok-secret');
  });

  test('GitHub 401 on a non-stream op is 401 token_expired', async () => {
    const { deps } = stub(() => new Response('{"message":"Bad credentials"}', { status: 401 }));
    const res = await handleProxy(await post(VIEWER), makeEnv(), RID, deps);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('token_expired');
  });

  test('other errors are 200 { ok: false } with a generic message, requestId and no upstream body', async () => {
    const { deps } = stub(() => new Response('{"message":"internal secret detail"}', { status: 500 }));
    for (const body of [FILES, VIEWER]) {
      const res = await handleProxy(await post(body), makeEnv(), RID, deps);
      expect(res.status).toBe(200);
      const text = await res.text();
      const b = JSON.parse(text) as { ok: boolean; error: { code: string; message: string }; requestId: string };
      expect(b).toMatchObject({ ok: false, error: { code: 'upstream' }, requestId: RID });
      expect(text).not.toContain('secret detail');
    }
  });

  test('GitHub rate limiting is 429 rate_limited with retryAfterSec', async () => {
    const { deps } = stub(() => new Response('{}', { status: 429, headers: { 'retry-after': '30' } }));
    const res = await handleProxy(await post(VIEWER), makeEnv(), RID, deps);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'rate_limited', retryAfterSec: 30 }, requestId: RID });
  });
});

describe('sessions and limits', () => {
  test('an expired access cookie is 401 token_expired without calling GitHub', async () => {
    const { deps, calls } = stub(gqlViewer);
    const c = await cookie(session({ exp: NOW }));
    const res = await handleProxy(await post(VIEWER, { cookie: c }), makeEnv(), RID, deps);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'token_expired' }, requestId: RID });
    expect(calls).toHaveLength(0);
  });

  test('a missing, tampered or wrongly shaped access cookie is 401 token_expired', async () => {
    const { deps, calls } = stub(gqlViewer);
    const env = makeEnv();
    const bad = [null, `${COOKIE_SESSION}=v1.zzzz.aaaa.bbbb`, await cookie({ at: 5, exp: NOW + 1000 })];
    for (const c of bad) {
      const res = await handleProxy(await post(VIEWER, { cookie: c }), env, RID, deps);
      expect(res.status).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('token_expired');
    }
    expect(calls).toHaveLength(0);
  });

  test('a write over WRITE_LIMITER is 429 write_cap and keys on sid; reads do not touch it', async () => {
    const write = vi.fn<Limit>(async () => ({ success: false }));
    const { deps, calls } = stub(gqlViewer);
    const env = makeEnv({ WRITE_LIMITER: { limit: write } });
    const res = await handleProxy(await post(WRITE), env, RID, deps);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'write_cap' }, requestId: RID });
    expect(write).toHaveBeenCalledWith({ key: 'sid-1' });
    expect(calls).toHaveLength(0);

    await handleProxy(await post(VIEWER), env, RID, deps);
    expect(write).toHaveBeenCalledTimes(1);
  });

  test('PROXY_LIMITER over the limit is 429 rate_limited with no upstream call; it keys on uid', async () => {
    const proxy = vi.fn<Limit>(async () => ({ success: false }));
    const { deps, calls } = stub(gqlViewer);
    const res = await handleProxy(await post(VIEWER), makeEnv({ PROXY_LIMITER: { limit: proxy } }), RID, deps);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'rate_limited' }, requestId: RID });
    expect(proxy).toHaveBeenCalledWith({ key: '42' });
    expect(calls).toHaveLength(0);
  });
});

describe('through worker.fetch', () => {
  test('logs only requestId, kind, op, status and ms, and the body carries that same requestId', async () => {
    const { deps } = stub(gqlViewer);
    void deps;
    const res = await worker.fetch(await post(WRITE, { cookie: null }), makeEnv(), {} as ExecutionContext);
    expect(res.status).toBe(401);
    const body = (await res.json()) as { requestId: string };
    const logged = JSON.parse(log.mock.calls[0]![0] as string) as Record<string, unknown>;
    expect(Object.keys(logged).sort()).toEqual(['kind', 'ms', 'op', 'requestId', 'status']);
    expect(logged).toMatchObject({ kind: 'gh-op', op: 'discardReview', status: 401, requestId: body.requestId });
    const all = JSON.stringify(log.mock.calls);
    expect(all).not.toContain('acme');
    expect(all).not.toContain('PRR_abc');
  });
});
