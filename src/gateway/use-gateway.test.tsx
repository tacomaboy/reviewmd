// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getMode, getPrefs, setMode, setPrefs } from '../storage/prefs';
import { RecentPrs } from '../storage/recent-prs';
import { useGateway, type GatewayState } from './use-gateway';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const pr = (n: number) => ({ owner: 'a', repo: 'b', number: n });

let host: HTMLElement;
let root: Root;
let state: GatewayState;
let calls: Array<{ url: string; method: string; headers: Headers }>;
function Probe() { state = useGateway(); return null; }

async function mount(handler: (url: string) => Response | Promise<Response>) {
  calls = [];
  vi.stubGlobal('fetch', async (u: string, init?: RequestInit) => { calls.push({ url: u, method: init?.method ?? 'GET', headers: new Headers(init?.headers) }); return handler(u); });
  await act(async () => { root.render(<Probe />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

beforeEach(() => {
  localStorage.clear();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const SESSION = { login: 'octo', uid: 7, exp: Date.now() + 6 * 3600_000, gen: 1 };
const seed = () => {
  RecentPrs.add('gh:7', pr(1)); RecentPrs.add('gh:8', pr(2));
  setPrefs('gh:7', { showResolved: true }); setPrefs('gh:8', { showResolved: true });
  localStorage.setItem('rmd:theme', 'dark');
};

describe('useGateway (GitHub sign-in)', () => {
  test('a signed-in visitor is ready, with a write-queued gateway, the worker mode stored, and the gh:<uid> user key', async () => {
    await mount((u) => (u === '/api/session' ? json(200, SESSION) : json(404, {})));
    expect(state).toMatchObject({ phase: 'ready', mode: 'worker', userKey: 'gh:7', login: 'octo' });
    expect(state.gateway).not.toBeNull();
    expect(getMode()).toBe('worker');
  });

  test('sign out: logout is POSTed, then only this user\'s recent PRs and prefs are cleared (theme stays)', async () => {
    seed();
    await mount((u) => (u === '/api/session' ? json(200, SESSION) : new Response(null, { status: 204 })));
    await act(async () => { await state.signOut(); });
    expect(calls.some((c) => c.url === '/api/auth/logout' && c.method === 'POST')).toBe(true);
    expect(RecentPrs.list('gh:7')).toEqual([]);
    expect(getPrefs('gh:7')).toEqual({ showResolved: false });
    expect(localStorage.getItem('rmd:prefs:gh:7')).toBeNull();
    expect(RecentPrs.list('gh:8')).toEqual([pr(2)]);
    expect(localStorage.getItem('rmd:prefs:gh:8')).not.toBeNull();
    expect(localStorage.getItem('rmd:theme')).toBe('dark');
    expect(getMode()).toBeNull();
    expect(state).toMatchObject({ phase: 'signed-out', gateway: null, userKey: null, notice: null });
  });

  test('sign out forgets an unfinished renewal, so a later sign-in reads a refused renewal as a takeover again (F-33)', async () => {
    localStorage.setItem('rmd:renew-pending', '1');
    await mount((u) => (u === '/api/session' ? json(200, SESSION) : new Response(null, { status: 204 })));
    await act(async () => { await state.signOut(); });
    expect(localStorage.getItem('rmd:renew-pending')).toBeNull();
  });

  test('sign out when the server cannot be reached still clears local data, and says so', async () => {
    seed();
    await mount((u) => { if (u === '/api/session') return json(200, SESSION); throw new TypeError('offline'); });
    await act(async () => { await state.signOut(); });
    expect(RecentPrs.list('gh:7')).toEqual([]);
    expect(state).toMatchObject({ phase: 'signed-out', notice: 'server-unreachable' });
  });

  test('"Sign out everywhere" uses its own route, names the account, and clears the same data', async () => {
    seed();
    await mount((u) => (u === '/api/session' ? json(200, SESSION) : json(200, { revoked: true })));
    await act(async () => { await state.signOutEverywhere(); });
    const sent = calls.find((c) => c.url === '/api/auth/logout-everywhere' && c.method === 'POST');
    expect(sent?.headers.get('x-rmd-uid')).toBe('7');
    expect(RecentPrs.list('gh:7')).toEqual([]);
    expect(state).toMatchObject({ phase: 'signed-out', notice: null });
  });

  test('"Sign out everywhere" that GitHub did not confirm signs out here and says the access may remain (F-7)', async () => {
    seed();
    await mount((u) => (u === '/api/session' ? json(200, SESSION) : json(200, { revoked: false })));
    await act(async () => { await state.signOutEverywhere(); });
    expect(RecentPrs.list('gh:7')).toEqual([]);
    expect(state).toMatchObject({ phase: 'signed-out', gateway: null, notice: 'not-revoked' });
  });

  test('401 is signed out, and a stale worker mode is dropped', async () => {
    setMode('worker');
    await mount((u) => (u === '/api/session' ? json(401, {}) : json(401, { code: 'reauth' })));
    expect(state).toMatchObject({ phase: 'signed-out', gateway: null });
    expect(getMode()).toBeNull();
  });

  test('a failing check is "check-failed": never signed out, nothing cleared, mode kept', async () => {
    seed(); setMode('worker');
    for (const answer of [() => json(500, {}), () => { throw new TypeError('offline'); }]) {
      await mount(answer);
      expect(state.phase).toBe('check-failed');
      expect(RecentPrs.list('gh:7')).toEqual([pr(1)]);
      expect(getMode()).toBe('worker');
      await act(async () => { state.retry(); });
    }
  });

  test('retry after "could not check" signs in when the server answers', async () => {
    let up = false;
    await mount((u) => (u === '/api/session' ? (up ? json(200, SESSION) : json(503, {})) : json(404, {})));
    expect(state.phase).toBe('check-failed');
    up = true;
    await act(async () => { state.retry(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(state.phase).toBe('ready');
  });
});

describe('useGateway (restore failures keep the device\'s choice)', () => {
  const out = () => json(401, {});
  test.each([
    ['a network error', () => { throw new TypeError('offline'); }],
    ['a 500', () => json(500, {})],
    ['a 502', () => json(502, {})],
  ])('refresh failing with %s at load is "check-failed", keeps rmd:mode and the user data', async (_n, refreshAnswer) => {
    seed(); setMode('worker');
    await mount((u) => (u === '/api/session' ? out() : refreshAnswer()));
    expect(state.phase).toBe('check-failed');
    expect(getMode()).toBe('worker');
    expect(RecentPrs.list('gh:7')).toEqual([pr(1)]);
  });

  test('refresh answering 503 is signed out and the stored mode is dropped', async () => {
    setMode('worker');
    await mount((u) => (u === '/api/session' ? out() : json(503, { code: 'app_unavailable' })));
    expect(state.phase).toBe('signed-out');
    expect(getMode()).toBeNull();
  });
});

describe('useGateway (slow-down banner)', () => {
  test('losing the sign-in clears the slow-down banner', async () => {
    const answers: Record<string, () => Response> = {
      '/api/session': () => json(200, { ...SESSION, exp: Date.now() + 6 * 3600_000 }),
      '/api/auth/refresh': () => json(401, { code: 'reauth' }),
    };
    let writes = 0;
    vi.stubGlobal('fetch', async (u: string, init?: RequestInit) => {
      if (u === '/api/gh/op') {
        const op = JSON.parse(String(init?.body)).op as string;
        if (op === 'replyToThread') { writes++; return json(429, { ok: false, error: { code: 'rate_limited', message: 'slow', retryAfterSec: 1 } }); }
        return json(401, { ok: false, error: { code: 'token_expired', message: 'x' } });
      }
      return (answers[u] ?? (() => json(404, {})))();
    });
    await act(async () => { root.render(<Probe />); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(state.phase).toBe('ready');
    let write: Promise<unknown> = Promise.resolve();
    await act(async () => {
      write = state.gateway!.call({ op: 'replyToThread', pr: pr(1), vars: { threadId: 'T', body: 'b', expectedPending: false } });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(state.slowDownUntil).not.toBeNull();
    await act(async () => { await state.gateway!.call({ op: 'getViewer', pr: pr(1), vars: {} }); });
    expect(state.phase).toBe('signed-out');
    expect(state.slowDownUntil).toBeNull();
    expect(writes).toBeGreaterThanOrEqual(1);
    void write;
  });
});

/** Lets the other tab's message arrive inside act, then checks; retried until it holds. */
async function settle(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    check();
  });
}

describe('useGateway (other tabs, F-6)', () => {
  let other: BroadcastChannel;
  let heard: unknown[];
  beforeEach(() => {
    other = new BroadcastChannel('rmd-auth');
    heard = [];
    other.onmessage = (e) => { heard.push(e.data); };
  });
  afterEach(() => other.close());
  const signedIn = (u: string) => (u === '/api/session' ? json(200, SESSION) : u === '/api/auth/logout' ? new Response(null, { status: 204 }) : json(404, {}));

  test('a page that is signed in tells the other tabs which account it is', async () => {
    await mount(signedIn);
    await vi.waitFor(() => expect(heard).toContainEqual({ type: 'signed-in', uid: 7 }));
  });

  test('another tab signing in as someone else drops this one to the sign-in page and stops its gateway', async () => {
    await mount(signedIn);
    const gateway = state.gateway!;
    sessionStorage.setItem('rmd:kept:gh:7|a/b#1|summary', JSON.stringify({ text: 'Unsent' }));
    other.postMessage({ type: 'signed-in', uid: 7 }); // the same account (a new tab, a reload): nothing happens
    other.postMessage({ type: 'signed-in', uid: 8 });
    await settle(() => expect(state.phase).toBe('signed-out'));
    expect(sessionStorage.getItem('rmd:kept:gh:7|a/b#1|summary')).toBeNull();
    expect(state).toMatchObject({ phase: 'signed-out', mode: null, gateway: null, userKey: null, login: null, notice: 'account-changed' });
    // A write still holding the old gateway (one waiting in the queue) never reaches the server.
    const before = calls.length;
    expect(await gateway.call({ op: 'replyToThread', pr: pr(1), vars: { threadId: 'T', body: 'b', expectedPending: false } }))
      .toMatchObject({ ok: false, error: { code: 'signed_out' } });
    expect(calls.length).toBe(before);
    expect(calls.some((c) => c.url.startsWith('/api/auth/'))).toBe(false);
  });

  test('the same account in another tab, or a junk message, leaves this tab as it is', async () => {
    await mount(signedIn);
    other.postMessage({ type: 'signed-in', uid: 7 });
    other.postMessage({ type: 'signed-in', uid: '8' });
    other.postMessage({ type: 'signed-out', extra: 1 });
    const probe = new BroadcastChannel('rmd-auth');
    const done = new Promise<void>((r) => { probe.onmessage = () => r(); });
    other.postMessage({ type: 'probe' });
    await act(async () => { await done; await new Promise((r) => setTimeout(r, 0)); });
    probe.close();
    expect(state).toMatchObject({ phase: 'ready', userKey: 'gh:7' });
  });

  test('another tab signing out drops this one too, without a sign-out request of its own', async () => {
    seed();
    await mount(signedIn);
    // F-15: comment text this tab kept for the account goes with it (sessionStorage is this tab's own).
    sessionStorage.setItem('rmd:kept:gh:7|a/b#1|summary', JSON.stringify({ text: 'Unsent' }));
    other.postMessage({ type: 'signed-out' });
    await settle(() => expect(state.phase).toBe('signed-out'));
    expect(sessionStorage.getItem('rmd:kept:gh:7|a/b#1|summary')).toBeNull();
    expect(state).toMatchObject({ gateway: null, notice: 'signed-out-elsewhere' });
    expect(calls.some((c) => c.url.startsWith('/api/auth/'))).toBe(false);
  });

  test('signing out here tells the other tabs', async () => {
    await mount(signedIn);
    await act(async () => { await state.signOut(); });
    await vi.waitFor(() => expect(heard).toContainEqual({ type: 'signed-out' }));
  });
});
