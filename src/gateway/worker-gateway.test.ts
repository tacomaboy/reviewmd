import { describe, expect, test } from 'vitest';
import { CAMO_HTML_CHARS } from '../../shared/gateway/catalog';
import { createMemoryLocks, createWorkerGateway, RENEW_INTERRUPTED_MESSAGE, TAKEN_OVER_MESSAGE } from './worker-gateway';
import { withWriteQueue } from './write-queue';

const REQ = { op: 'getViewer' as const, pr: { owner: 'a', repo: 'b', number: 1 }, vars: {} };
const NOW = 1_000_000_000_000;
const FAR = NOW + 6 * 3600_000;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const OK = { ok: true, data: { login: 'octo', id: 1, avatarUrl: 'x' }, requestId: 'r' };
const EXPIRED = { ok: false, error: { code: 'token_expired', message: 'Your GitHub sign-in has expired.' }, requestId: 'r' };

type Log = string[];
/** A scripted Worker: tokens are good until `valid` is flipped; /api/auth/refresh flips it and bumps gen. */
function fakeWorker(o: { gen?: number; exp?: number; refresh?: () => Response | Promise<Response>; session?: () => Response; opBody?: () => Response } = {}) {
  const log: Log = [];
  const w = { gen: o.gen ?? 1, exp: o.exp ?? FAR, valid: false, headers: [] as Array<Record<string, string>> };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const h = Object.fromEntries(new Headers(init?.headers).entries());
    w.headers.push(h);
    if (url === '/api/session') { log.push('session'); return o.session ? o.session() : json(200, { login: 'octo', uid: 7, exp: w.exp, gen: w.gen }); }
    if (url === '/api/auth/refresh') {
      log.push('refresh');
      if (o.refresh) { const r = await o.refresh(); if (r.status === 200) { w.valid = true; w.gen += 1; } return r; }
      w.valid = true; w.gen += 1; w.exp = FAR;
      return json(200, { exp: w.exp, gen: w.gen });
    }
    if (url === '/api/gh/op') {
      log.push('op');
      if (o.opBody) return o.opBody();
      return w.valid ? json(200, OK) : json(401, EXPIRED);
    }
    throw new Error(`unexpected ${url}`);
  };
  return { fetch, w, log };
}
const start = (f: ReturnType<typeof fakeWorker>, extra = {}) =>
  createWorkerGateway({ fetch: f.fetch, locks: createMemoryLocks(), now: () => NOW, ...extra });

describe('worker gateway', () => {
  test('POSTs the op as JSON with X-ReviewMD on every /api request', async () => {
    const f = fakeWorker({ opBody: () => json(200, OK) });
    const gw = start(f);
    const r = await gw.call(REQ);
    expect(r).toMatchObject({ ok: true, data: { login: 'octo' } });
    expect(f.log).toEqual(['session', 'op']);
    for (const h of f.w.headers) expect(h['x-reviewmd']).toBe('1');
    expect(f.w.headers.at(-1)!['content-type']).toBe('application/json');
  });

  test('sends exactly { op, pr, vars }', async () => {
    let body = '';
    const f = fakeWorker();
    const inner = f.fetch;
    const gw = start(f, { fetch: async (i: RequestInfo | URL, init?: RequestInit) => { if (String(i) === '/api/gh/op') body = String(init?.body); return inner(i, init); } });
    f.w.valid = true;
    await gw.call(REQ);
    expect(JSON.parse(body)).toEqual({ op: 'getViewer', pr: REQ.pr, vars: {} });
  });

  test('401 token_expired triggers one refresh then retries once', async () => {
    const f = fakeWorker();
    const gw = start(f);
    const r = await gw.call(REQ);
    expect(r.ok).toBe(true);
    expect(f.log).toEqual(['session', 'op', 'session', 'refresh', 'op']);
  });

  test('a second token_expired after one refresh means signed out, with no loop', async () => {
    const f = fakeWorker({ opBody: () => json(401, EXPIRED) });
    const gw = start(f);
    const lost: string[] = [];
    gw.onAuthLost((why) => lost.push(why));
    const r = await gw.call(REQ);
    expect(r).toMatchObject({ ok: false, error: { code: 'signed_out' } });
    expect(f.log.filter((x) => x === 'refresh')).toHaveLength(1);
    expect(f.log.filter((x) => x === 'op')).toHaveLength(2);
    expect(lost).toEqual(['expired']);
  });

  test('another tab already refreshed (gen changed): no refresh call, just retry', async () => {
    let n = 0;
    const f = fakeWorker({
      session: () => json(200, { login: 'octo', uid: 7, exp: FAR, gen: n++ === 0 ? 1 : 2 }),
      opBody: () => (f.log.filter((x) => x === 'op').length === 1 ? json(401, EXPIRED) : json(200, OK)),
    });
    const gw = start(f);
    const r = await gw.call(REQ);
    expect(r.ok).toBe(true);
    expect(f.log).toEqual(['session', 'op', 'session', 'op']);
  });

  test('concurrent calls during a refresh wait for it (shared/exclusive lock) and are retried once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const f = fakeWorker({ refresh: async () => { await gate; return json(200, { exp: FAR, gen: 2 }); } });
    const gw = start(f);
    const calls = [gw.call(REQ), gw.call(REQ), gw.call(REQ)];
    await new Promise((r) => setTimeout(r, 20));
    // all three have failed once and are waiting on the single refresh
    expect(f.log.filter((x) => x === 'refresh')).toHaveLength(1);
    const late = gw.call(REQ); // arrives mid-refresh: must not reach the server yet
    await new Promise((r) => setTimeout(r, 20));
    expect(f.log.filter((x) => x === 'op')).toHaveLength(3);
    release();
    const results = await Promise.all([...calls, late]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(f.log.filter((x) => x === 'refresh')).toHaveLength(1);
    expect(f.log.filter((x) => x === 'op')).toHaveLength(3 + 3 + 1);
  });

  test('409 from refresh: taken over, with the link text, and signed out', async () => {
    const f = fakeWorker({ refresh: () => json(409, { code: 'refresh_reused', message: 'x', requestId: 'r' }) });
    const gw = start(f);
    const lost: string[] = [];
    gw.onAuthLost((why) => lost.push(why));
    const r = await gw.call(REQ);
    expect(r).toMatchObject({ ok: false, error: { code: 'signed_out', message: TAKEN_OVER_MESSAGE } });
    expect(TAKEN_OVER_MESSAGE).toContain('https://github.com/settings/apps/authorizations');
    expect(TAKEN_OVER_MESSAGE).toMatch(/taken over/);
    expect(lost).toEqual(['taken_over']);
  });

  test('refresh answering 401 means signed out', async () => {
    const f = fakeWorker({ refresh: () => json(401, { code: 'reauth', message: 'x', requestId: 'r' }) });
    const gw = start(f);
    const lost: string[] = [];
    gw.onAuthLost((why) => lost.push(why));
    expect((await gw.call(REQ)).ok).toBe(false);
    expect(lost).toEqual(['expired']);
  });

  test('refresh that cannot reach GitHub (502) is not "signed out": the caller gets an upstream error', async () => {
    const f = fakeWorker({ refresh: () => json(502, { code: 'upstream_error', message: 'x', requestId: 'r' }) });
    const gw = start(f);
    const lost: string[] = [];
    gw.onAuthLost((why) => lost.push(why));
    expect(await gw.call(REQ)).toMatchObject({ ok: false, error: { code: 'upstream' } });
    expect(lost).toEqual([]);
  });

  test('refreshes ahead when under 5 minutes remain, and not otherwise', async () => {
    const soon = fakeWorker({ exp: NOW + 4 * 60_000, opBody: () => json(200, OK) });
    await start(soon).call(REQ);
    expect(soon.log).toEqual(['session', 'session', 'refresh', 'op']);

    const later = fakeWorker({ exp: NOW + 6 * 60_000, opBody: () => json(200, OK) });
    await start(later).call(REQ);
    expect(later.log).toEqual(['session', 'op']);
  });

  test('after a refresh-ahead the next call does not refresh again', async () => {
    const f = fakeWorker({ exp: NOW + 60_000, opBody: () => json(200, OK) });
    const gw = start(f);
    await gw.call(REQ); await gw.call(REQ);
    expect(f.log.filter((x) => x === 'refresh')).toHaveLength(1);
  });

  test('a failed refresh-ahead does not block the call', async () => {
    const f = fakeWorker({ exp: NOW + 60_000, refresh: () => json(502, {}), opBody: () => json(200, OK) });
    expect((await start(f).call(REQ)).ok).toBe(true);
  });

  test('a network failure is an upstream error, never signed out', async () => {
    const f = fakeWorker();
    const gw = createWorkerGateway({ fetch: async (i) => { if (String(i) === '/api/gh/op') throw new TypeError('offline'); return f.fetch(i); }, locks: createMemoryLocks(), now: () => NOW });
    const lost: string[] = [];
    gw.onAuthLost((why) => lost.push(why));
    expect(await gw.call(REQ)).toMatchObject({ ok: false, error: { code: 'upstream' } });
    expect(lost).toEqual([]);
  });

  test('errors carried by 200 and 429 responses pass through with retryAfterSec', async () => {
    const rl = { ok: false, error: { code: 'rate_limited', message: 'm', retryAfterSec: 42 }, requestId: 'r' };
    const f = fakeWorker({ opBody: () => json(429, rl) });
    expect(await start(f).call(REQ)).toEqual({ ok: false, error: rl.error });
    const nf = fakeWorker({ opBody: () => json(200, { ok: false, error: { code: 'not_found', message: 'nope' }, requestId: 'r' }) });
    expect(await start(nf).call(REQ)).toEqual({ ok: false, error: { code: 'not_found', message: 'nope' } });
  });

  test('unrecognised answers (HTML, 500, 403 envelope) become a generic upstream error', async () => {
    for (const res of [() => new Response('<html>', { status: 502 }), () => json(500, { oops: 1 }), () => json(403, { code: 'forbidden', message: 'x', requestId: 'r' })]) {
      const f = fakeWorker({ opBody: res });
      expect(await start(f).call(REQ)).toMatchObject({ ok: false, error: { code: 'upstream' } });
    }
  });

  test('a signed-out answer tries one refresh (the access cookie may simply have lapsed) and then reports signed out', async () => {
    const f = fakeWorker({ opBody: () => json(401, { ok: false, error: { code: 'signed_out', message: 'x' }, requestId: 'r' }), refresh: () => json(401, { code: 'reauth', message: 'x', requestId: 'r' }) });
    const gw = start(f);
    const lost: string[] = [];
    gw.onAuthLost((why) => lost.push(why));
    expect(await gw.call(REQ)).toMatchObject({ ok: false, error: { code: 'signed_out' } });
    expect(lost).toEqual(['expired']);
    expect(f.log.filter((x) => x === 'refresh')).toHaveLength(1);
  });

  test('a raw stream answer is decoded: listPrFiles gives { files, nextPage } with nextPage from the Link header', async () => {
    const page = [{ filename: 'a.md', status: 'modified', sha: 's1', patch: '@@ -1 +1 @@', additions: 1, deletions: 1 }];
    const f = fakeWorker({ opBody: () => new Response(JSON.stringify(page), { status: 200, headers: { 'X-RMD-Raw': '1', Link: '<https://api.github.com/repositories/1/pulls/1/files?page=2>; rel="next"' } }) });
    const r = await start(f).call({ op: 'listPrFiles', pr: REQ.pr, vars: { page: 1 } });
    expect(r).toMatchObject({ ok: true, data: { files: [{ path: 'a.md', blobSha: 's1' }], nextPage: 2 } });
  });

  test('a raw renderMarkdown answer decodes GitHub HTML as text', async () => {
    const html = '<p><img src="https://camo.githubusercontent.com/e2e-image" data-canonical-src="https://example.com/image.png" alt=""></p>';
    const f = fakeWorker({ opBody: () => new Response(html, { headers: { 'X-RMD-Raw': '1' } }) });
    expect(await start(f).call({ op: 'renderMarkdown', pr: REQ.pr, vars: { text: '![](https://example.com/image.png)' } }))
      .toEqual({ ok: true, data: { html } });
  });

  test('raw renderMarkdown accepts UTF-8 split across chunks at the character cap', async () => {
    const bytes = new TextEncoder().encode('\ufeff' + '€'.repeat(CAMO_HTML_CHARS));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, bytes.length - 1));
        controller.enqueue(bytes.subarray(bytes.length - 1));
        controller.close();
      },
    });
    const f = fakeWorker({ opBody: () => new Response(body, { headers: { 'X-RMD-Raw': '1' } }) });
    const r = await start(f).call({ op: 'renderMarkdown', pr: REQ.pr, vars: { text: 'x' } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.html).toHaveLength(CAMO_HTML_CHARS);
      expect(r.data.html.at(-1)).toBe('€');
    }
  });

  test('raw renderMarkdown cancels the stream as soon as it exceeds the character cap', async () => {
    const chunks = [new Uint8Array(CAMO_HTML_CHARS).fill(65), Uint8Array.of(65), Uint8Array.of(66)];
    let pulled = 0;
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[pulled++];
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() { canceled = true; },
    }, { highWaterMark: 0 });
    const f = fakeWorker({ opBody: () => new Response(body, { headers: { 'X-RMD-Raw': '1' } }) });
    expect(await start(f).call({ op: 'renderMarkdown', pr: REQ.pr, vars: { text: 'x' } }))
      .toMatchObject({ ok: false, error: { code: 'upstream' } });
    expect(pulled).toBe(2);
    expect(canceled).toBe(true);
  });

  test('raw listThreads and pollPr still decode GitHub JSON', async () => {
    const pullRequest = {
      headRefOid: 'head', updatedAt: '2026-12-12',
      reviewThreads: { nodes: [], pageInfo: { endCursor: 'next', hasNextPage: true } },
    };
    const f = fakeWorker({ opBody: () => new Response(JSON.stringify({ data: { repository: { pullRequest } } }), { headers: { 'X-RMD-Raw': '1' } }) });
    const gw = start(f);
    expect(await gw.call({ op: 'listThreads', pr: REQ.pr, vars: { after: null } }))
      .toEqual({ ok: true, data: { threads: [], endCursor: 'next', hasNextPage: true, headOid: 'head' } });
    expect(await gw.call({ op: 'pollPr', pr: REQ.pr, vars: {} }))
      .toEqual({ ok: true, data: { headOid: 'head', updatedAt: '2026-12-12', threads: [] } });
  });

  test('an invalid JSON answer from a raw listPrFiles call is an upstream error', async () => {
    const f = fakeWorker({ opBody: () => new Response('not json{', { status: 200, headers: { 'X-RMD-Raw': '1' } }) });
    expect(await start(f).call({ op: 'listPrFiles', pr: REQ.pr, vars: { page: 1 } })).toMatchObject({ ok: false, error: { code: 'upstream' } });
  });

  test('a raw answer without a Link header has no next page; a non-raw JSON answer is unchanged', async () => {
    const raw = fakeWorker({ opBody: () => new Response('[]', { status: 200, headers: { 'X-RMD-Raw': '1' } }) });
    expect(await start(raw).call({ op: 'listPrFiles', pr: REQ.pr, vars: { page: 1 } })).toEqual({ ok: true, data: { files: [], nextPage: null } });
    const plain = fakeWorker({ opBody: () => json(200, OK) });
    expect(await start(plain).call(REQ)).toMatchObject({ ok: true, data: { login: 'octo' } });
  });
});

describe('restore: refresh failures at page load (R75)', () => {
  const out401 = () => json(401, { code: 'signed_out', message: 'x', requestId: 'r' });
  const withRefresh = (refresh: () => Response) => fakeWorker({ session: out401, refresh });

  test('a network error during the refresh is "could not check", not signed out', async () => {
    const f = withRefresh(() => { throw new TypeError('offline'); });
    expect(await start(f).restore({ tryRefresh: true })).toEqual({ kind: 'error' });
  });

  test.each([500, 502, 504])('refresh answering %i is "could not check"', async (status) => {
    const f = withRefresh(() => json(status, { code: 'upstream_error', message: 'x', requestId: 'r' }));
    expect(await start(f).restore({ tryRefresh: true })).toEqual({ kind: 'error' });
  });

  test('refresh answering 503 (no GitHub App) or 400 app_misconfigured is signed out', async () => {
    expect(await start(withRefresh(() => json(503, { code: 'app_unavailable', message: 'x', requestId: 'r' }))).restore({ tryRefresh: true })).toEqual({ kind: 'out' });
    expect(await start(withRefresh(() => json(400, { code: 'app_misconfigured', message: 'x', requestId: 'r' }))).restore({ tryRefresh: true })).toEqual({ kind: 'out' });
  });

  test('refresh answering 401 is signed out; 409 is signed out and taken over', async () => {
    expect(await start(withRefresh(() => json(401, { code: 'reauth', message: 'x', requestId: 'r' }))).restore({ tryRefresh: true })).toEqual({ kind: 'out' });
    expect(await start(withRefresh(() => json(409, { code: 'taken_over', message: 'x', requestId: 'r' }))).restore({ tryRefresh: true })).toEqual({ kind: 'out', why: 'taken_over' });
  });

  test('a session that turns out good inside the lock (another tab refreshed) is not refreshed again', async () => {
    let reads = 0;
    const f = fakeWorker({ session: () => (++reads === 1 ? out401() : json(200, { login: 'octo', uid: 7, exp: FAR, gen: 2 })) });
    expect(await start(f).restore({ tryRefresh: true })).toMatchObject({ kind: 'in', session: { gen: 2 } });
    expect(f.log).not.toContain('refresh');
  });
});

describe('restore (page load)', () => {
  test('200 → signed in with the session; nothing else is called', async () => {
    const f = fakeWorker();
    expect(await start(f).restore()).toEqual({ kind: 'in', session: { login: 'octo', uid: 7, exp: FAR, gen: 1 } });
    expect(f.log).toEqual(['session']);
  });

  test('401 with no refresh cookie → signed out; with one, it restores and re-reads', async () => {
    const out = fakeWorker({ session: () => json(401, { code: 'signed_out', message: 'x', requestId: 'r' }), refresh: () => json(401, { code: 'reauth', message: 'x', requestId: 'r' }) });
    expect(await start(out).restore({ tryRefresh: true })).toEqual({ kind: 'out' });
    expect(out.log).toEqual(['session', 'session', 'refresh']);
    const plain = fakeWorker({ session: () => json(401, { code: 'signed_out', message: 'x', requestId: 'r' }) });
    expect(await start(plain).restore()).toEqual({ kind: 'out' });
    expect(plain.log).toEqual(['session']); // a device that never signed in with GitHub makes no refresh call
    const down = fakeWorker({ session: () => json(401, { code: 'signed_out', message: 'x', requestId: 'r' }), refresh: () => json(503, { code: 'app_unavailable', message: 'x', requestId: 'r' }) });
    expect(await start(down).restore({ tryRefresh: true })).toEqual({ kind: 'out' }); // refresh unavailable: signed out, not "could not check"

    let signedIn = false;
    const f = fakeWorker({ session: () => (signedIn ? json(200, { login: 'octo', uid: 7, exp: FAR, gen: 2 }) : json(401, { code: 'signed_out', message: 'x', requestId: 'r' })), refresh: () => { signedIn = true; return json(200, { exp: FAR, gen: 2 }); } });
    expect(await start(f).restore({ tryRefresh: true })).toMatchObject({ kind: 'in', session: { gen: 2 } });
  });

  test('any other status or a network error is "could not check", never signed out', async () => {
    for (const session of [() => json(500, {}), () => json(503, {}), () => { throw new TypeError('offline'); }]) {
      expect(await start(fakeWorker({ session })).restore()).toEqual({ kind: 'error' });
    }
  });
});

describe('memory locks', () => {
  test('shared holders overlap; exclusive waits for them and blocks later ones', async () => {
    const locks = createMemoryLocks();
    const order: string[] = [];
    let done1!: () => void;
    const hold1 = new Promise<void>((r) => { done1 = r; });
    const a = locks.request('x', { mode: 'shared' }, async () => { order.push('a+'); await hold1; order.push('a-'); });
    const b = locks.request('x', { mode: 'shared' }, async () => { order.push('b'); });
    const e = locks.request('x', { mode: 'exclusive' }, async () => { order.push('e'); });
    const c = locks.request('x', { mode: 'shared' }, async () => { order.push('c'); });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(['a+', 'b']);
    done1();
    await Promise.all([a, b, e, c]);
    expect(order).toEqual(['a+', 'b', 'a-', 'e', 'c']);
  });

  test('a throwing holder releases the lock', async () => {
    const locks = createMemoryLocks();
    await expect(locks.request('x', { mode: 'exclusive' }, async () => { throw new Error('x'); })).rejects.toThrow('x');
    await expect(locks.request('x', { mode: 'exclusive' }, async () => 'ok')).resolves.toBe('ok');
  });
});

/** A Storage held in memory: the gateway remembers an unfinished renewal there (F-33). */
function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => { m.delete(k); },
    setItem: (k, v) => { m.set(k, String(v)); },
  };
}

/**
 * A Worker that, like the real one, refuses an op whose X-RMD-Uid is not the cookie's account (F-6). `cookieUid` is whose
 * sign-in the browser's cookies hold right now; another tab signing in as someone else changes it.
 */
function accountWorker(o: { cookieUid: number }) {
  const log: string[] = [];
  const sent: Array<{ op: string; uid: string | null }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const h = new Headers(init?.headers);
    if (url === '/api/session') { log.push('session'); return json(200, { login: `user${o.cookieUid}`, uid: o.cookieUid, exp: FAR, gen: 1 }); }
    if (url === '/api/auth/refresh') { log.push('refresh'); return json(200, { exp: FAR, gen: 2, uid: o.cookieUid }); }
    if (url === '/api/gh/op') {
      const op = (JSON.parse(String(init?.body)) as { op: string }).op;
      log.push(`op:${op}`);
      sent.push({ op, uid: h.get('x-rmd-uid') });
      if (h.get('x-rmd-uid') !== String(o.cookieUid)) return json(401, { ok: false, error: { code: 'signed_out', message: 'x' }, requestId: 'r' });
      return json(200, { ok: true, data: { threadId: 'T', commentId: 'C' }, requestId: 'r' });
    }
    throw new Error(`unexpected ${url}`);
  };
  return { fetch, log, sent };
}
const REPLY = { op: 'replyToThread' as const, pr: REQ.pr, vars: { threadId: 'T', body: 'b', expectedPending: false } };

describe('bound to the account the page loaded for (F-6)', () => {
  test('every op says which account it is for (X-RMD-Uid), and so does a refresh once that is known', async () => {
    const f = fakeWorker();
    const gw = start(f);
    expect((await gw.call(REQ)).ok).toBe(true);
    const ops = f.w.headers.filter((_h, i) => f.log[i] === 'op');
    expect(ops.length).toBe(2);
    for (const h of ops) expect(h['x-rmd-uid']).toBe('7');
    expect(f.w.headers[f.log.indexOf('refresh')]!['x-rmd-uid']).toBe('7');
  });

  test('a session that turns out to be another account ends the page: signed out, account_changed, no refresh, no retry', async () => {
    let uid = 7;
    const f = fakeWorker({
      session: () => json(200, { login: 'x', uid, exp: FAR, gen: 1 }),
      // The Worker refuses an op naming another account than the cookie's.
      opBody: () => (uid === 7 ? json(200, OK) : json(401, { ok: false, error: { code: 'signed_out', message: 'x' }, requestId: 'r' })),
    });
    const gw = start(f);
    const lost: string[] = [];
    gw.onAuthLost((why) => lost.push(why));
    expect((await gw.call(REQ)).ok).toBe(true);
    uid = 8; // another tab signed in as someone else
    f.log.length = 0;
    expect(await gw.call(REQ)).toMatchObject({ ok: false, error: { code: 'signed_out' } });
    expect(lost).toEqual(['account_changed']);
    expect(f.log).toEqual(['op', 'session']); // the refused op, then the read that shows the other account: nothing more
  });

  test('a refresh that renews another account\'s sign-in is account_changed, and the op is not sent again', async () => {
    let gen = 1;
    const f = fakeWorker({
      session: () => (gen === 1 ? json(200, { login: 'x', uid: 7, exp: FAR, gen: 1 }) : json(401, { code: 'signed_out', message: 'x', requestId: 'r' })),
      refresh: () => json(200, { exp: FAR, gen: 2, uid: 8 }),
      opBody: () => { gen = 2; return json(401, EXPIRED); },
    });
    const gw = start(f);
    const lost: string[] = [];
    gw.onAuthLost((why) => lost.push(why));
    expect(await gw.call(REQ)).toMatchObject({ ok: false, error: { code: 'signed_out' } });
    expect(lost).toEqual(['account_changed']);
    expect(f.log.filter((x) => x === 'op')).toHaveLength(1);
  });

  test('after the sign-in is lost, every later call answers signed_out without a request', async () => {
    const f = fakeWorker({ refresh: () => json(401, { code: 'reauth', message: 'x', requestId: 'r' }) });
    const gw = start(f);
    await gw.call(REQ);
    const before = f.log.length;
    expect(await gw.call(REQ)).toMatchObject({ ok: false, error: { code: 'signed_out' } });
    expect(f.log.length).toBe(before);
  });

  test('a write waiting in the queue when another tab signs in as someone else is refused, never sent as that account', async () => {
    const account = { cookieUid: 7 };
    const w = accountWorker(account);
    const gw = createWorkerGateway({ fetch: w.fetch, locks: createMemoryLocks(), now: () => NOW });
    const lost: string[] = [];
    gw.onAuthLost((why) => lost.push(why));
    let release!: () => void;
    let waiting!: () => void;
    const isWaiting = new Promise<void>((r) => { waiting = r; });
    const spacing = new Promise<void>((r) => { release = r; });
    let clock = NOW;
    const queued = withWriteQueue(gw, {
      onSlowDown: () => {}, now: () => clock,
      sleep: async (ms) => { if (ms > 0) { waiting(); await spacing; clock += ms; } },
    });
    expect((await queued.call(REPLY)).ok).toBe(true);
    const second = queued.call(REPLY); // waits out the 1 s spacing behind the first
    await isWaiting;
    w.log.length = 0;
    account.cookieUid = 8; // another tab signs in as account 8: the shared cookies now hold that sign-in
    release();
    expect(await second).toMatchObject({ ok: false, error: { code: 'signed_out' } });
    expect(lost).toEqual(['account_changed']);
    // Sent once, still naming account 7, which the Worker refused; never re-sent after reading the new account.
    expect(w.sent.filter((s) => s.op === 'replyToThread')).toEqual([{ op: 'replyToThread', uid: '7' }, { op: 'replyToThread', uid: '7' }]);
    expect(w.log).not.toContain('refresh');
  });

  test('end(): a write waiting in the queue never goes out, and nothing else does either', async () => {
    const w = accountWorker({ cookieUid: 7 });
    const gw = createWorkerGateway({ fetch: w.fetch, locks: createMemoryLocks(), now: () => NOW });
    let release!: () => void;
    let waiting!: () => void;
    const isWaiting = new Promise<void>((r) => { waiting = r; });
    const spacing = new Promise<void>((r) => { release = r; });
    let clock = NOW;
    const queued = withWriteQueue(gw, {
      onSlowDown: () => {}, now: () => clock,
      sleep: async (ms) => { if (ms > 0) { waiting(); await spacing; clock += ms; } },
    });
    expect((await queued.call(REPLY)).ok).toBe(true);
    const second = queued.call(REPLY);
    await isWaiting;
    const before = w.log.length;
    gw.end();
    release();
    expect(await second).toMatchObject({ ok: false, error: { code: 'signed_out' } });
    expect(await gw.call(REQ)).toMatchObject({ ok: false, error: { code: 'signed_out' } });
    expect(w.log.length).toBe(before);
  });
});

describe('a renewal cut off earlier is not reported as a takeover (F-33)', () => {
  const conflict = () => json(409, { code: 'refresh_reused', message: 'x', requestId: 'r' });

  test('a 409 after this browser\'s previous renewal ended in an error gets the gentler message', async () => {
    const storage = memoryStorage();
    let n = 0;
    const f = fakeWorker({ exp: NOW + 60_000, refresh: () => (++n === 1 ? json(502, {}) : conflict()), opBody: () => json(200, OK) });
    // The renewal ahead of expiry fails (GitHub slow); the call still goes through on the old token.
    expect((await start(f, { storage }).call(REQ)).ok).toBe(true);
    // A later page, same browser: the next renewal is refused because the slow one had in fact used the token.
    const later = start(f, { storage });
    const lost: string[] = [];
    later.onAuthLost((why) => lost.push(why));
    expect(await later.call(REQ)).toMatchObject({ ok: false, error: { code: 'signed_out', message: RENEW_INTERRUPTED_MESSAGE } });
    expect(lost).toEqual(['renew_interrupted']);
    expect(RENEW_INTERRUPTED_MESSAGE).toContain('https://github.com/settings/apps/authorizations');
    expect(RENEW_INTERRUPTED_MESSAGE).not.toMatch(/taken over/);
  });

  test('so does a 409 after a renewal whose answer never arrived (the tab closed, or the network dropped)', async () => {
    const storage = memoryStorage();
    const f = fakeWorker({ session: () => json(401, { code: 'signed_out', message: 'x', requestId: 'r' }), refresh: () => { throw new TypeError('offline'); } });
    expect(await start(f, { storage }).restore({ tryRefresh: true })).toEqual({ kind: 'error' });
    const g = fakeWorker({ session: () => json(401, { code: 'signed_out', message: 'x', requestId: 'r' }), refresh: conflict });
    expect(await start(g, { storage }).restore({ tryRefresh: true })).toEqual({ kind: 'out', why: 'renew_interrupted' });
  });

  test('a 409 with no earlier failure is still "taken over", and a successful renewal forgets an old failure', async () => {
    const storage = memoryStorage();
    expect(await start(fakeWorker({ session: () => json(401, {}), refresh: conflict }), { storage }).restore({ tryRefresh: true })).toEqual({ kind: 'out', why: 'taken_over' });
    let n = 0;
    const f = fakeWorker({ exp: NOW + 60_000, refresh: () => (++n === 1 ? json(502, {}) : json(200, { exp: FAR, gen: 3, uid: 7 })), opBody: () => json(200, OK) });
    await start(f, { storage }).call(REQ); // fails
    await start(f, { storage }).call(REQ); // succeeds
    expect(await start(fakeWorker({ session: () => json(401, {}), refresh: conflict }), { storage }).restore({ tryRefresh: true })).toEqual({ kind: 'out', why: 'taken_over' });
  });
});
