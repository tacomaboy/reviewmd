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
let calls: Array<{ url: string; method: string }>;
function Probe() { state = useGateway(); return null; }

async function mount(handler: (url: string) => Response | Promise<Response>) {
  calls = [];
  vi.stubGlobal('fetch', async (u: string, init?: RequestInit) => { calls.push({ url: u, method: init?.method ?? 'GET' }); return handler(u); });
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

  test('sign out when the server cannot be reached still clears local data, and says so', async () => {
    seed();
    await mount((u) => { if (u === '/api/session') return json(200, SESSION); throw new TypeError('offline'); });
    await act(async () => { await state.signOut(); });
    expect(RecentPrs.list('gh:7')).toEqual([]);
    expect(state).toMatchObject({ phase: 'signed-out', notice: 'server-unreachable' });
  });

  test('"Sign out everywhere" uses its own route and clears the same data', async () => {
    seed();
    await mount((u) => (u === '/api/session' ? json(200, SESSION) : new Response(null, { status: 204 })));
    await act(async () => { await state.signOutEverywhere(); });
    expect(calls.some((c) => c.url === '/api/auth/logout-everywhere' && c.method === 'POST')).toBe(true);
    expect(RecentPrs.list('gh:7')).toEqual([]);
    expect(state.phase).toBe('signed-out');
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
