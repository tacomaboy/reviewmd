import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { version } from '../package.json';
import { decodeResponse } from '../shared/gateway/decode';
import type { OpResult } from '../shared/gateway/types';
import type { Env } from './config';
import { COOKIE_SESSION, type SessionPayload } from './cookies';
import worker from './index';
import { handleProxy, RETRY_AFTER_SEC, type ProxyDeps } from './proxy';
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
      Origin: APP, 'X-ReviewMD': '1', 'Content-Type': 'application/json', 'X-RMD-Uid': '42',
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

/** Through worker.fetch, as the app receives it: index.ts adds the lockdown headers (the one withApiHeaders wrap). */
async function viaWorker(req: Request, deps: ProxyDeps, env = makeEnv()): Promise<Response> {
  vi.stubGlobal('fetch', deps.fetch);
  try {
    return await worker.fetch(req, env, {} as ExecutionContext);
  } finally {
    vi.unstubAllGlobals();
  }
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
      headers: { Origin: APP, 'X-ReviewMD': '1', 'Content-Type': 'application/json', 'X-RMD-Uid': '42', Cookie: await cookie() },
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
    expect(calls[0]!.headers['user-agent']).toBe(`Review-MD/${version}`);
    expect(calls[0]!.headers['accept']).toBe('application/vnd.github+json');
  });
});

describe('refused GitHub origins (C1)', () => {
  test('an http GitHub origin gets the generic upstream error and no fetch, so no token leaves', async () => {
    const { deps, calls } = stub(() => new Response('[]', { status: 200 }));
    const res = await handleProxy(await post(FILES), makeEnv({ GITHUB_API_ORIGIN: 'http://api.github.com', GITHUB_WEB_ORIGIN: 'http://github.com' }), RID, deps);
    expect(calls).toHaveLength(0);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'upstream' }, requestId: RID });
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
    const res = await viaWorker(await post(FILES), deps);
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

  test('a stream op forwards the upstream Link header (and nothing else), only when it is at most 2,048 characters', async () => {
    const link = '<https://api.gh.test/repositories/1/pulls/1/files?page=2>; rel="next"';
    const { deps } = stub(() => new Response('[]', { status: 200, headers: { link, 'set-cookie': 'evil=1', 'x-github-request-id': 'abc' } }));
    const res = await viaWorker(await post(FILES), deps);
    expect(res.headers.get('link')).toBe(link);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('x-github-request-id')).toBeNull();
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    const long = stub(() => new Response('[]', { status: 200, headers: { link: `<https://x/${'a'.repeat(2100)}>; rel="next"` } }));
    expect((await viaWorker(await post(FILES), long.deps)).headers.get('link')).toBeNull();
  });

  test('handleProxy sets only X-RMD-Raw and Link on a stream answer: the one withApiHeaders wrap is in index.ts (ledger 258 M3)', async () => {
    const link = '<https://api.gh.test/repositories/1/pulls/1/files?page=2>; rel="next"';
    const { deps } = stub(() => new Response('[]', { status: 200, headers: { link, 'content-type': 'text/html', 'set-cookie': 'evil=1', 'x-github-request-id': 'abc' } }));
    const res = await handleProxy(await post(FILES), makeEnv(), RID, deps);
    expect([...res.headers.keys()].sort()).toEqual(['link', 'x-rmd-raw']);
  });

  test('Link is passed on for listPrFiles only, the one op that pages by it', async () => {
    const link = '<https://api.gh.test/x?page=2>; rel="next"';
    const { deps } = stub(() => new Response(JSON.stringify({ data: { repository: { pullRequest: { headRefOid: 'h', updatedAt: 'u', reviewThreads: { nodes: [], pageInfo: { endCursor: null, hasNextPage: false } } } } } }), { status: 200, headers: { link } }));
    const res = await viaWorker(await post({ op: 'pollPr', pr: PR, vars: {} }), deps);
    expect(res.headers.get('x-rmd-raw')).toBe('1');
    expect(res.headers.get('link')).toBeNull();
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

  test('a missing, tampered or wrongly shaped access cookie is 401 signed_out', async () => {
    const { deps, calls } = stub(gqlViewer);
    const env = makeEnv();
    const bad = [null, `${COOKIE_SESSION}=v1.zzzz.aaaa.bbbb`, await cookie({ at: 5, exp: NOW + 1000 })];
    for (const c of bad) {
      const res = await handleProxy(await post(VIEWER, { cookie: c }), env, RID, deps);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ ok: false, error: { code: 'signed_out', message: "You're signed out of GitHub." }, requestId: RID });
    }
    expect(calls).toHaveLength(0);
  });

  test('a write over WRITE_LIMITER is 429 write_cap and keys on sid; reads do not touch it', async () => {
    const write = vi.fn<Limit>(async () => ({ success: false }));
    const { deps, calls } = stub(gqlViewer);
    const env = makeEnv({ WRITE_LIMITER: { limit: write } });
    const res = await handleProxy(await post(WRITE), env, RID, deps);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'write_cap', retryAfterSec: RETRY_AFTER_SEC }, requestId: RID });
    expect(RETRY_AFTER_SEC).toBe(60);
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
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'rate_limited', retryAfterSec: RETRY_AFTER_SEC }, requestId: RID });
    expect(RETRY_AFTER_SEC).toBe(60);
    expect(proxy).toHaveBeenCalledWith({ key: '42' });
    expect(calls).toHaveLength(0);
  });
});

describe('through worker.fetch', () => {
  test('a cookie-less 401 logs only requestId, kind, status and ms (no op) and the body carries that same requestId', async () => {
    const res = await worker.fetch(await post(WRITE, { cookie: null }), makeEnv(), {} as ExecutionContext);
    expect(res.status).toBe(401);
    const body = (await res.json()) as { requestId: string };
    const logged = JSON.parse(log.mock.calls[0]![0] as string) as Record<string, unknown>;
    expect(Object.keys(logged).sort()).toEqual(['kind', 'ms', 'requestId', 'status']);
    expect(logged).toMatchObject({ kind: 'gh-op', status: 401, requestId: body.requestId });
    const all = JSON.stringify(log.mock.calls);
    expect(all).not.toContain('acme');
    expect(all).not.toContain('PRR_abc');
    expect(all).not.toContain('discardReview');
  });

  test('listPrFiles keeps the Link header all the way out of worker.fetch, with the lockdown headers and only those', async () => {
    const link = '<https://api.gh.test/repositories/1/pulls/7/files?per_page=100&page=2>; rel="next"';
    vi.stubGlobal('fetch', async () => new Response('[]', { status: 200, headers: { link, 'set-cookie': 'evil=1', 'x-github-request-id': 'abc' } }));
    let res: Response;
    try {
      res = await worker.fetch(await post(FILES), makeEnv(), {} as ExecutionContext);
    } finally { vi.unstubAllGlobals(); }
    expect(res.status).toBe(200);
    expect(res.headers.get('link')).toBe(link);
    expect(res.headers.get('x-rmd-raw')).toBe('1');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('x-github-request-id')).toBeNull();
  });

  test('a pull request with 250 changed files is read in full: pages 2 and 3 are asked for, and the last page ends the list', async () => {
    const pages = new Map<number, unknown[]>([[1, []], [2, []], [3, []]]);
    for (let i = 0; i < 250; i++) {
      pages.get(Math.floor(i / 100) + 1)!.push({ filename: `docs/f${i}.md`, status: 'modified', sha: String(i).padStart(40, '0'), patch: '@@ -1 +1 @@', additions: 1, deletions: 1 });
    }
    const asked: number[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const page = Number(new URL(String(input instanceof Request ? input.url : input)).searchParams.get('page'));
      asked.push(page);
      const next = page < 3 ? `<https://api.gh.test/repositories/1/pulls/7/files?per_page=100&page=${page + 1}>; rel="next", ` : '';
      const link = `${next}<https://api.gh.test/repositories/1/pulls/7/files?per_page=100&page=1>; rel="first"`;
      return new Response(JSON.stringify(pages.get(page) ?? []), { status: 200, headers: { link } });
    });
    // What the app does with each answer (src/gateway/worker-gateway.ts, src/pr/use-pull-request.ts readFiles).
    const files: string[] = [];
    let page: number | null = 1;
    try {
      while (page !== null) {
        const res = await worker.fetch(await post({ ...FILES, vars: { page } }), makeEnv(), {} as ExecutionContext);
        expect(res.headers.get('x-rmd-raw')).toBe('1');
        const r: OpResult<'listPrFiles'> = decodeResponse('listPrFiles', { status: 200, headers: res.headers, body: await res.json() }, { pr: PR, vars: { page }, now: NOW });
        if (!r.ok) throw new Error(r.error.code);
        files.push(...r.data.files.map((f) => f.path));
        page = r.data.nextPage;
      }
    } finally { vi.unstubAllGlobals(); }
    expect(asked).toEqual([1, 2, 3]);
    expect(files).toHaveLength(250);
    expect(new Set(files).size).toBe(250);
  });

  test('an authenticated request logs the op as well, and nothing else', async () => {
    vi.stubGlobal('fetch', async () => gqlViewer());
    try {
      const res = await worker.fetch(await post(VIEWER), makeEnv(), {} as ExecutionContext);
      expect(res.status).toBe(200);
    } finally { vi.unstubAllGlobals(); }
    const logged = JSON.parse(log.mock.calls[0]![0] as string) as Record<string, unknown>;
    expect(Object.keys(logged).sort()).toEqual(['kind', 'ms', 'op', 'requestId', 'status']);
    expect(logged).toMatchObject({ kind: 'gh-op', op: 'getViewer', status: 200 });
  });
});

describe('check order (R45): the body is only read for an authenticated caller under the limit', () => {
  async function watched(c: string | null) {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) { pulled = true; ctl.enqueue(new TextEncoder().encode(JSON.stringify(VIEWER))); ctl.close(); },
    }, { highWaterMark: 0 });
    const req = new Request(`${APP}/api/gh/op`, {
      method: 'POST', body, duplex: 'half',
      headers: { Origin: APP, 'X-ReviewMD': '1', 'Content-Type': 'application/json', 'X-RMD-Uid': '42', ...(c ? { Cookie: c } : {}) },
    } as RequestInit);
    return { req, wasPulled: () => pulled };
  }

  test('no cookie, a bad cookie or an expired cookie never reads the body', async () => {
    const { deps } = stub(gqlViewer);
    for (const c of [null, `${COOKIE_SESSION}=v1.zzzz.aaaa.bbbb`, await cookie(session({ exp: NOW }))]) {
      const { req, wasPulled } = await watched(c);
      expect((await handleProxy(req, makeEnv(), RID, deps)).status).toBe(401);
      expect(wasPulled()).toBe(false);
    }
  });

  test('PROXY_LIMITER over the limit never reads the body', async () => {
    const { deps } = stub(gqlViewer);
    const { req, wasPulled } = await watched(await cookie());
    const env = makeEnv({ PROXY_LIMITER: { limit: async () => ({ success: false }) } });
    expect((await handleProxy(req, env, RID, deps)).status).toBe(429);
    expect(wasPulled()).toBe(false);
  });

  test('an unauthenticated request leaves info.op unset; an authenticated one sets it', async () => {
    const { deps } = stub(gqlViewer);
    const a: { op?: string } = {};
    await handleProxy(await post(VIEWER, { cookie: null }), makeEnv(), RID, deps, a);
    expect(a.op).toBeUndefined();
    const b: { op?: string } = {};
    await handleProxy(await post(VIEWER), makeEnv(), RID, deps, b);
    expect(b.op).toBe('getViewer');
  });
});

describe('nested extra keys (C1)', () => {
  test('a write op with an extra or nested key in vars is 400 invalid with no GitHub call', async () => {
    const { deps, calls } = stub(gqlViewer);
    const base = { reviewId: 'PRR_abc', path: 'a.md', body: 'hi', subjectType: 'LINE', line: 3 };
    for (const vars of [
      { ...base, extra: { nested: 1 } },
      { ...base, path: { value: 'a.md', extra: 1 } },
      { ...base, body: ['hi', { extra: 1 }] },
    ]) {
      const res = await handleProxy(await post({ op: 'addDraftThread', pr: PR, vars }), makeEnv(), RID, deps);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, error: { code: 'invalid' }, requestId: RID });
    }
    const res = await handleProxy(await post({ op: 'discardReview', pr: { ...PR, extra: { a: 1 } }, vars: { reviewId: 'PRR_abc' } }), makeEnv(), RID, deps);
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe('403 mapping through the proxy (R9, C2)', () => {
  test.each([
    ['Resource not accessible by integration', 'not_installed'],
    ['Must have admin rights to Repository.', 'forbidden'],
  ])('a GitHub 403 "%s" is 200 %s with no upstream text', async (message, code) => {
    for (const op of [VIEWER, FILES]) {
      const { deps } = stub(() => new Response(JSON.stringify({ message }), { status: 403 }));
      const res = await handleProxy(await post(op), makeEnv(), RID, deps);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({ ok: false, error: { code }, requestId: RID });
      expect(text).not.toContain(message);
    }
  });
});

describe('ownership through the proxy (R20, C3)', () => {
  const node = (typename: string) => new Response(JSON.stringify({
    data: {
      repository: { pullRequest: { id: 'PR_1' } },
      node: { __typename: typename, pullRequest: { id: 'PR_1' }, viewerDidAuthor: true, state: 'PENDING' },
    },
  }), { status: 200 });

  test('the node(id) query runs before the mutation', async () => {
    const { deps, calls } = stub((c) => c.body.includes('mutation')
      ? new Response(JSON.stringify({ data: { deletePullRequestReview: { clientMutationId: null } } }), { status: 200 })
      : node('PullRequestReview'));
    const res = await handleProxy(await post(WRITE), makeEnv(), RID, deps);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body).toContain('node(');
    expect(calls[0]!.body).not.toContain('mutation');
    expect(calls[1]!.body).toContain('deletePullRequestReview');
  });

  test("a node that is not that PR's review is refused with no mutation call", async () => {
    const { deps, calls } = stub(() => node('PullRequestReviewThread'));
    const res = await handleProxy(await post(WRITE), makeEnv(), RID, deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'forbidden' }, requestId: RID });
    expect(calls).toHaveLength(1);
    expect(calls.some((c) => c.body.includes('mutation'))).toBe(false);
  });
});

describe('the GitHub timeout bounds time-to-headers only (M1)', () => {
  test('headers that arrive in time but a body that streams after the timeout still streams completely', async () => {
    const deps: ProxyDeps = {
      now: () => NOW, timeoutMs: 40,
      fetch: async (_i, init) => {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            const t = setTimeout(() => { c.enqueue(new TextEncoder().encode('[{"x":1}]')); c.close(); }, 150);
            init?.signal?.addEventListener('abort', () => { clearTimeout(t); c.error(new Error('aborted')); });
          },
        });
        return new Response(body, { status: 200 });
      },
    };
    const res = await handleProxy(await post(FILES), makeEnv(), RID, deps);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('[{"x":1}]');
  });

  test('headers that never arrive end in an upstream error after the timeout', async () => {
    const deps: ProxyDeps = {
      now: () => NOW, timeoutMs: 40,
      fetch: (_i, init) => new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
      }),
    };
    const res = await handleProxy(await post(VIEWER), makeEnv(), RID, deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'upstream' }, requestId: RID });
  });

  test('an executor-provided signal is combined with the timeout, not replaced', async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const deps: ProxyDeps = { now: () => NOW, timeoutMs: 40, fetch: async (_i, init) => { seen.push(init?.signal ?? undefined); return gqlViewer(); } };
    await handleProxy(await post(VIEWER), makeEnv(), RID, deps);
    expect(seen[0]).toBeInstanceOf(AbortSignal);
  });
});

describe('every op is bound to the account the tab was loaded for (F-6)', () => {
  const signedOutBody = { ok: false, error: { code: 'signed_out' }, requestId: RID };

  test('X-RMD-Uid naming another account is 401 signed_out: nothing reaches GitHub and the body is never read', async () => {
    const { deps, calls } = stub(gqlViewer);
    for (const uid of ['7', '', '042', '4.2e1', '42,42']) {
      let pulled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(ctl) { pulled = true; ctl.enqueue(new TextEncoder().encode(JSON.stringify(WRITE))); ctl.close(); },
      }, { highWaterMark: 0 });
      const req = new Request(`${APP}/api/gh/op`, {
        method: 'POST', body, duplex: 'half',
        headers: { Origin: APP, 'X-ReviewMD': '1', 'Content-Type': 'application/json', 'X-RMD-Uid': uid, Cookie: await cookie() },
      } as RequestInit);
      const res = await handleProxy(req, makeEnv(), RID, deps);
      expect(res.status, JSON.stringify(uid)).toBe(401);
      expect(await res.json()).toMatchObject(signedOutBody);
      expect(pulled).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  test('a request without X-RMD-Uid is refused the same way: the app always says who it expects', async () => {
    const { deps, calls } = stub(gqlViewer);
    const req = await post(WRITE);
    const headers = new Headers(req.headers);
    headers.delete('X-RMD-Uid');
    const res = await handleProxy(new Request(req, { headers }), makeEnv(), RID, deps);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject(signedOutBody);
    expect(calls).toHaveLength(0);
  });

  test('another account\'s expired cookie is signed_out, not token_expired: the tab must not refresh it', async () => {
    const { deps, calls } = stub(gqlViewer);
    const res = await handleProxy(await post(VIEWER, { cookie: await cookie(session({ uid: 43, exp: NOW })) }), makeEnv(), RID, deps);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject(signedOutBody);
    expect(calls).toHaveLength(0);
  });

  test('the matching uid goes through, and the uid never reaches GitHub or the log', async () => {
    const { deps, calls } = stub(gqlViewer);
    const res = await handleProxy(await post(VIEWER), makeEnv(), RID, deps);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers['x-rmd-uid']).toBeUndefined();
    const logged = await worker.fetch(await post(VIEWER, { headers: { 'X-RMD-Uid': '7' } }), makeEnv(), {} as ExecutionContext);
    expect(logged.status).toBe(401);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/"7"|x-rmd-uid/i);
  });
});
