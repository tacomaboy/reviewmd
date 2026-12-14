import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { WriteLimiter } from '../../shared/gateway/limiter';
import * as Q from '../../shared/gateway/queries';
import type { VaultResponse } from '../../shared/vault-protocol';
import { Hub, type FakeChannel } from './channel.testing';
import { startGatewayFrame, VAULT_WRITE_LIMITS, type FrameWindow } from './gateway-frame';
import { createVaultSession, type VaultSession } from './session';
import { createVaultStore, type VaultStore } from './store';
import { createWallet, type Wallet } from './wallet';

const APP = 'https://app.example';
const PR = { owner: 'acme', repo: 'docs', number: 7 };
const GET_VIEWER = { op: 'getViewer', pr: PR, vars: {} };
const RESOLVE = { op: 'resolveThread', pr: PR, vars: { threadId: 'PRRT_1' } };
const HOUR = 3_600_000;

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function fakeWindow(opts: { top?: boolean } = {}) {
  const parent = { name: 'parent' } as unknown as Window;
  const listeners: ((e: MessageEvent) => void)[] = [];
  const win: FrameWindow = {
    top: null as unknown as Window,
    parent,
    addEventListener: (_t: 'message', fn: (e: MessageEvent) => void) => { listeners.push(fn); },
    removeEventListener: (_t: 'message', fn: (e: MessageEvent) => void) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
  };
  (win as { top: unknown }).top = opts.top ? win : ({ name: 'top' } as unknown);
  if (opts.top) (win as { parent: unknown }).parent = win;
  const post = (data: unknown, o: { origin?: string; source?: unknown; ports?: MessagePort[] } = {}) => {
    const ev = { data, origin: o.origin ?? APP, source: 'source' in o ? o.source : parent, ports: o.ports ?? [] } as unknown as MessageEvent;
    for (const l of [...listeners]) l(ev);
  };
  return { win, parent, post, listenerCount: () => listeners.length };
}

// The frame under test is one vault page: `store`, `wallet` and `session` are its own. `other` is a second vault page
// on the same channel (the Keys window, or another tab's frame), driven as raw messages or through `otherSession`.
let hub: Hub;
let channel: FakeChannel;
let session: VaultSession;
let store: VaultStore;
let wallet: Wallet;
let other: FakeChannel;
let fetchCalls: { url: string; mutation: boolean; headers: Record<string, string> }[];
let fetchStatus: number;
let fetchHeaders: Record<string, string>;
/** When set, what GitHub answers to a mutation (reads still get `fetchStatus`). */
let mutationStatus: number | null;
const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const query = typeof init?.body === 'string' ? (JSON.parse(init.body) as { query?: string }).query : undefined;
  const mutation = query === Q.RMD_resolveThread;
  const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
  fetchCalls.push({ url: String(input), mutation, headers: Object.fromEntries([...new Headers(init?.headers).entries()].map(([k, v]) => [k.toLowerCase(), v])) });
  if (mutation && mutationStatus !== null) return new Response(JSON.stringify({ message: 'slow down' }), { status: mutationStatus, headers: { 'content-type': 'application/json', ...fetchHeaders } });
  if (mutation) return ok({ resolveReviewThread: { thread: { isResolved: true } } });
  // the thread belongs to this pull request (the gateway checks before any write)
  if (query === Q.RMD_node) return ok({ repository: { pullRequest: { id: 'PR_node1' } }, node: { __typename: 'PullRequestReviewThread', pullRequest: { id: 'PR_node1' } } });
  if (fetchStatus === 200) return new Response(JSON.stringify({ data: { viewer: { login: 'amy', databaseId: 1, avatarUrl: 'https://x/y' } } }), { status: 200, headers: { 'content-type': 'application/json' } });
  return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: fetchStatus, headers: { 'content-type': 'application/json', ...fetchHeaders } });
}) as unknown as typeof fetch;

const workingKey = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

/** Passphrase mode, unlocked in this page. Returns the window's `until`. */
async function unlockVault(ms = HOUR): Promise<number> {
  await store.setConfig({ mode: 'passphrase' });
  const until = Date.now() + ms;
  await store.setUnlocked(await workingKey(), until);
  return until;
}

function boot(w = fakeWindow(), appOrigin = APP, limiter?: WriteLimiter) {
  const handle = startGatewayFrame({ win: w.win, appOrigin, store, wallet, fetch: fakeFetch, ...(limiter ? { limiter } : {}) });
  return { ...w, handle };
}

/** Do the handshake; returns the app's end of the port with a response/event inbox. */
function connect(f: ReturnType<typeof boot>) {
  const ch = new MessageChannel();
  const inbox: unknown[] = [];
  ch.port2.onmessage = (e) => inbox.push(e.data);
  f.post({ type: 'rmd-port', v: 2 }, { ports: [ch.port1] });
  const ask = async (msg: unknown): Promise<VaultResponse | undefined> => {
    const before = inbox.length;
    ch.port2.postMessage(msg);
    await tick();
    const answers = inbox.slice(before).filter((m) => typeof m === 'object' && m !== null && 'id' in m);
    return answers.length > 0 ? (answers[answers.length - 1] as VaultResponse) : undefined;
  };
  const events = () => inbox.filter((m) => typeof m === 'object' && m !== null && 'kind' in m);
  return { ask, inbox, events, close: () => { ch.port1.close(); ch.port2.close(); } };
}

beforeEach(async () => {
  hub = new Hub();
  channel = hub.create();
  other = hub.create();
  session = createVaultSession({ channel, hasPeers: async () => false });
  store = createVaultStore({ session });
  await store.wipe();
  wallet = createWallet(store);
  fetchCalls = [];
  fetchStatus = 200;
  fetchHeaders = {};
  mutationStatus = null;
});
afterEach(async () => {
  vi.useRealTimers();
  await store.wipe();
  session.stop();
});

describe('gateway frame', () => {
  test('refuses to run unframed', () => {
    const f = boot(fakeWindow({ top: true }));
    expect(f.handle.started).toBe(false);
    expect(f.listenerCount()).toBe(0);
  });

  test('refuses to run when the parent is not reachable', () => {
    const w = fakeWindow();
    (w.win as { parent: unknown }).parent = null;
    expect(boot(w).handle.started).toBe(false);
  });

  test('ignores ports from the wrong origin, wrong source, or without exactly one port; silent', async () => {
    const f = boot();
    expect(f.handle.started).toBe(true);
    const bad: { origin?: string; source?: unknown; ports?: number }[] = [
      { origin: 'https://evil.example' }, { source: {} }, { source: null }, { ports: 0 }, { ports: 2 },
    ];
    for (const b of bad) {
      const chs = Array.from({ length: Math.max(b.ports ?? 1, 1) }, () => new MessageChannel());
      const inbox: unknown[] = [];
      chs[0]!.port2.onmessage = (e) => inbox.push(e.data);
      f.post({ type: 'rmd-port', v: 2 }, { origin: b.origin, ...('source' in b ? { source: b.source } : {}), ports: chs.slice(0, b.ports ?? 1).map((c) => c.port1) });
      chs[0]!.port2.postMessage({ id: 1, kind: 'status' });
      await tick();
      expect(inbox).toEqual([]);
    }
    // a good handshake still works afterwards (bad attempts did not use up the one slot)
    const app = connect(f);
    expect((await app.ask({ id: 1, kind: 'status' }))?.id).toBe(1);
  });

  test('ignores a second rmd-port message after one was accepted, and another version (1, before ops named their account)', async () => {
    const f = boot();
    const first = connect(f);
    const second = connect(f);
    expect((await first.ask({ id: 1, kind: 'status' }))?.id).toBe(1);
    expect(await second.ask({ id: 1, kind: 'status' })).toBeUndefined();
    const f2 = boot();
    const ch = new MessageChannel();
    const inbox: unknown[] = [];
    ch.port2.onmessage = (e) => inbox.push(e.data);
    f2.post({ type: 'rmd-port', v: 1 }, { ports: [ch.port1] });
    ch.port2.postMessage({ id: 1, kind: 'status' });
    await tick();
    expect(inbox).toEqual([]);
  });

  test('locked vault answers an op with error locked and names the owner', async () => {
    const app = connect(boot());
    const r = await app.ask({ id: 1, kind: 'op', req: GET_VIEWER });
    expect(r?.result).toMatchObject({ ok: false, error: { code: 'locked', owner: 'acme' } });
    expect(fetchCalls).toEqual([]);
  });

  test('an unlocked vault with no key for that owner also answers locked with the owner', async () => {
    await unlockVault();
    const app = connect(boot());
    const r = await app.ask({ id: 1, kind: 'op', req: GET_VIEWER });
    expect(r?.result).toMatchObject({ ok: false, error: { code: 'locked', owner: 'acme' } });
  });

  test('runs an op with the wallet token (case-insensitive owner) and never leaks it', async () => {
    await unlockVault();
    await wallet.put('Acme', { token: 'github_pat_SECRET', kind: 'fine-grained', login: 'amy' });
    const app = connect(boot());
    const r = await app.ask({ id: 1, kind: 'op', req: GET_VIEWER });
    expect(r?.result).toMatchObject({ ok: true });
    expect(fetchCalls[0]!.headers['authorization']).toBe('Bearer github_pat_SECRET');
    expect(fetchCalls[0]!.headers['user-agent']).toBeUndefined();
    expect(JSON.stringify(app.inbox)).not.toContain('SECRET');
  });

  describe('R289: a write runs only as the account the app asked for it as', () => {
    const KEY_CHANGED = { ok: false, error: { code: 'unauthorized', message: 'Your keys were locked or changed while this was waiting, so it was not sent. Try again.', owner: 'acme' } };

    test('the same account, in any case, runs; a read needs no account', async () => {
      await unlockVault();
      await wallet.put('acme', { token: 'github_pat_amy', kind: 'fine-grained', login: 'Amy' });
      const app = connect(boot());
      expect((await app.ask({ id: 1, kind: 'op', req: RESOLVE, account: 'amy' }))?.result).toMatchObject({ ok: true });
      expect((await app.ask({ id: 2, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: true });
      expect(fetchCalls.filter((x) => x.mutation).map((x) => x.headers['authorization'])).toEqual(['Bearer github_pat_amy']);
    });

    test('a write asked for as one account, when the key now belongs to another, is refused before anything is sent', async () => {
      await unlockVault();
      await wallet.put('acme', { token: 'github_pat_bob', kind: 'fine-grained', login: 'bob' }); // replaced while it waited
      const app = connect(boot());
      expect((await app.ask({ id: 1, kind: 'op', req: RESOLVE, account: 'amy' }))?.result).toEqual(KEY_CHANGED);
      expect(fetchCalls).toEqual([]);
    });

    test('a key replaced between the account check and the write being admitted is refused; nothing is sent', async () => {
      await unlockVault();
      await wallet.put('acme', { token: 'github_pat_amy', kind: 'fine-grained', login: 'amy' });
      const real = wallet;
      wallet = { ...real, async keyFor(owner) {
        const k = await real.keyFor(owner);
        await real.put('acme', { token: 'github_pat_bob', kind: 'fine-grained', login: 'bob' }); // right after the read
        return k;
      } };
      const app = connect(boot());
      expect((await app.ask({ id: 1, kind: 'op', req: RESOLVE, account: 'amy' }))?.result).toEqual(KEY_CHANGED);
      expect(fetchCalls).toEqual([]);
    });

    test('a write with no account is refused before anything is sent', async () => {
      await unlockVault();
      await wallet.put('acme', { token: 'github_pat_amy', kind: 'fine-grained', login: 'amy' });
      const app = connect(boot());
      expect((await app.ask({ id: 1, kind: 'op', req: RESOLVE }))?.result).toEqual(KEY_CHANGED);
      expect(fetchCalls).toEqual([]);
    });
  });

  test('GitHub 401 maps to unauthorized with the owner', async () => {
    await unlockVault();
    await wallet.put('acme', { token: 'github_pat_x', kind: 'fine-grained', login: 'amy' });
    fetchStatus = 401;
    const app = connect(boot());
    const r = await app.ask({ id: 1, kind: 'op', req: GET_VIEWER });
    expect(r?.result).toMatchObject({ ok: false, error: { code: 'unauthorized', owner: 'acme' } });
  });

  test('rejects an invalid op request without touching GitHub', async () => {
    await unlockVault();
    await wallet.put('acme', { token: 'github_pat_x', kind: 'fine-grained', login: 'amy' });
    const app = connect(boot());
    const r = await app.ask({ id: 1, kind: 'op', req: { op: 'getViewer', pr: PR, vars: { x: 1 } } });
    expect(r?.result).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(fetchCalls).toEqual([]);
  });

  test('ignores unknown kinds, openKeys, oversized and malformed port messages', async () => {
    const app = connect(boot());
    expect(await app.ask({ id: 1, kind: 'openKeys', owner: 'acme' })).toBeUndefined();
    expect(await app.ask({ kind: 'status' })).toBeUndefined();
    expect(await app.ask({ id: 1, kind: 'status', extra: 1 })).toBeUndefined();
    expect(await app.ask('hello')).toBeUndefined();
    const big = { id: 2, kind: 'op', req: { ...GET_VIEWER, vars: { text: 'a'.repeat(600 * 1024) } } };
    expect(await app.ask(big)).toBeUndefined();
  });

  test('status reports locked, configured and owners', async () => {
    const app = connect(boot());
    expect((await app.ask({ id: 1, kind: 'status' }))?.result).toEqual({ locked: false, configured: false, owners: [] });
    await unlockVault();
    await wallet.put('acme', { token: 'github_pat_x', kind: 'fine-grained', login: 'amy' });
    expect((await app.ask({ id: 2, kind: 'status' }))?.result).toEqual({
      locked: false, configured: true, owners: [{ owner: 'acme', login: 'amy', kind: 'fine-grained' }],
    });
    await store.clearUnlocked();
    expect(((await app.ask({ id: 3, kind: 'status' }))?.result as { locked: boolean }).locked).toBe(true);
  });

  test('what another vault page does reaches the app as unlocked / keysChanged / locked events', async () => {
    const app = connect(boot());
    other.postMessage({ type: 'dataKey', key: await workingKey(), until: Date.now() + HOUR });
    other.postMessage({ type: 'keysChanged' });
    other.postMessage({ type: 'locked' });
    other.postMessage({ type: 'bogus' });
    other.postMessage('nope');
    await tick();
    expect(app.inbox).toEqual([
      { kind: 'event', event: 'unlocked' }, { kind: 'event', event: 'keysChanged' }, { kind: 'event', event: 'locked' },
    ]);
  });

  test('emits locked, once, when the unlock window runs out, and the saved key stops working', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(2_000_000);
    await unlockVault(HOUR);
    await wallet.put('acme', { token: 'github_pat_x', kind: 'fine-grained', login: 'amy' });
    const app = connect(boot());
    expect((await app.ask({ id: 1, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: true });
    vi.setSystemTime(2_000_000 + HOUR);
    const r = await app.ask({ id: 2, kind: 'op', req: GET_VIEWER });
    expect(r?.result).toMatchObject({ ok: false, error: { code: 'locked', owner: 'acme', message: 'Your keys are locked. Unlock them to continue.' } });
    await app.ask({ id: 3, kind: 'status' });
    expect(app.events()).toEqual([{ kind: 'event', event: 'locked' }]);
  });

  test('normalises the configured origin: a trailing slash or path still matches (M7)', async () => {
    for (const configured of [`${APP}/`, `${APP}/some/path`]) {
      const app = connect(boot(fakeWindow(), configured));
      expect((await app.ask({ id: 1, kind: 'status' }))?.id).toBe(1);
    }
    expect(boot(fakeWindow(), 'not a url').handle.started).toBe(false);
  });

  describe('F-4, R261: the working key comes from the other open vault pages, never from disk', () => {
    /** A second vault page with its own memory, sharing only the channel and IndexedDB. */
    function secondPage(peers: boolean) {
      const s = createVaultSession({ channel: hub.create(), hasPeers: async () => peers, peerWaitMs: 150 });
      const st = createVaultStore({ session: s });
      return { session: s, store: st, wallet: createWallet(st) };
    }

    test('a frame opened while another page is unlocked answers unlocked from its first status, and can use the saved key', async () => {
      await unlockVault();
      await wallet.put('acme', { token: 'github_pat_SAVED', kind: 'fine-grained', login: 'amy' });
      const page = secondPage(true);
      const handle = startGatewayFrame({ win: fakeWindow().win, appOrigin: APP, store: page.store, wallet: page.wallet, fetch: fakeFetch });
      expect(handle.started).toBe(true);
      await page.session.whenReady();
      expect(await page.store.getUnlocked()).not.toBeNull();
      expect(await page.wallet.tokenFor('acme')).toBe('github_pat_SAVED');
      handle.stop();
    });

    test('a frame opened with no other vault page is locked, whatever was unlocked before', async () => {
      await unlockVault();
      await wallet.put('acme', { token: 'github_pat_SAVED', kind: 'fine-grained', login: 'amy' });
      session.stop(); // the last vault page closes (a reload of the only Review-MD tab)
      const page = secondPage(false);
      const w = fakeWindow();
      const handle = startGatewayFrame({ win: w.win, appOrigin: APP, store: page.store, wallet: page.wallet, fetch: fakeFetch });
      const app = connect({ ...w, handle });
      expect((await app.ask({ id: 1, kind: 'status' }))?.result).toEqual({ locked: true, configured: true, owners: [{ owner: 'acme', login: 'amy', kind: 'fine-grained' }] });
      expect((await app.ask({ id: 2, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked', owner: 'acme' } });
      expect(fetchCalls).toEqual([]);
      handle.stop();
    });

    test('the first status waits for the other pages\' answer instead of saying locked too early', async () => {
      await unlockVault();
      const s = createVaultSession({ channel: hub.create(), hasPeers: async () => true, peerWaitMs: 2000 });
      const st = createVaultStore({ session: s });
      const w = fakeWindow();
      const handle = startGatewayFrame({ win: w.win, appOrigin: APP, store: st, wallet: createWallet(st), fetch: fakeFetch });
      const app = connect({ ...w, handle });
      expect((await app.ask({ id: 1, kind: 'status' }))?.result).toMatchObject({ locked: false, configured: true });
      handle.stop();
    });
  });

  describe('F-5: the lock request', () => {
    test('lock forgets the working key and the memory-only keys here and in every other page, and answers with the status', async () => {
      const until = await unlockVault();
      await wallet.put('acme', { token: 'github_pat_SAVED', kind: 'fine-grained', login: 'amy' });
      await wallet.put('other', { token: 'ghp_MEMSECRET', kind: 'classic', login: 'amy' });
      const peer = createVaultSession({ channel: hub.create(), hasPeers: async () => true });
      await peer.whenReady();
      expect(peer.getUnlocked()?.until).toBe(until);
      expect(peer.memTokens()).toHaveLength(1);

      const app = connect(boot());
      const r = await app.ask({ id: 1, kind: 'lock' });
      expect(r).toEqual({ id: 1, result: { locked: true, configured: true, owners: [{ owner: 'acme', login: 'amy', kind: 'fine-grained' }] } });
      expect(await store.getUnlocked()).toBeNull();
      expect(await wallet.tokenFor('acme')).toBeNull();
      expect(await wallet.tokenFor('other')).toBeNull();
      expect(peer.getUnlocked()).toBeNull();
      expect(peer.memTokens()).toEqual([]);
      expect(channel.posted).toContainEqual({ type: 'locked' });
      expect(JSON.stringify(app.inbox)).not.toContain('SECRET');
      peer.stop();
    });

    test('session mode: lock forgets the session-only keys', async () => {
      await store.setConfig({ mode: 'session' });
      await wallet.put('acme', { token: 'github_pat_x', kind: 'fine-grained', login: 'amy' });
      const app = connect(boot());
      expect((await app.ask({ id: 1, kind: 'lock' }))?.result).toEqual({ locked: false, configured: true, owners: [] });
      expect((await app.ask({ id: 2, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked' } });
    });

    test('a lock request with anything extra is ignored', async () => {
      await unlockVault();
      const app = connect(boot());
      expect(await app.ask({ id: 1, kind: 'lock', owner: 'acme' })).toBeUndefined();
      expect(await store.getUnlocked()).not.toBeNull();
    });
  });

  describe('memory tokens follow the unlock window (R57, I1, F-25)', () => {
    const memMsg = (until: number | null) => ({ type: 'memToken', owner: 'Acme', login: 'amy', kind: 'classic', token: 'ghp_MEMSECRET', until });
    const owners = async (app: ReturnType<typeof connect>, id: number) => ((await app.ask({ id, kind: 'status' }))?.result as { owners: unknown[] }).owners;

    test('passphrase mode: a memory token stops working after a lock and leaves status', async () => {
      const until = await unlockVault();
      const app = connect(boot());
      other.postMessage(memMsg(until));
      await tick();
      expect((await app.ask({ id: 1, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: true });
      expect(await owners(app, 2)).toHaveLength(1);
      await store.clearUnlocked();
      fetchCalls.length = 0;
      expect(await owners(app, 3)).toEqual([]);
      expect((await app.ask({ id: 4, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked', owner: 'acme' } });
      expect(fetchCalls).toEqual([]);
      // it was dropped, so a later unlock does not resurrect it
      await unlockVault();
      expect(await owners(app, 5)).toEqual([]);
    });

    test('passphrase mode: a memory token stops working when the window expires', async () => {
      const until = await unlockVault(150);
      const app = connect(boot());
      other.postMessage(memMsg(until));
      await tick();
      expect((await app.ask({ id: 1, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: true });
      await tick(250);
      expect((await app.ask({ id: 2, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked' } });
      expect(await owners(app, 3)).toEqual([]);
    });

    test('F-25: an older-style key from yesterday\'s window is not kept when the vault is unlocked again before the frame is used', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(3_000_000);
      const until = await unlockVault(8 * HOUR);
      const app = connect(boot());
      other.postMessage(memMsg(until));
      await tick();
      expect(await owners(app, 1)).toHaveLength(1);
      // The laptop sleeps past the window; nothing asks the frame anything. Then the Keys window unlocks again.
      vi.setSystemTime(3_000_000 + 9 * HOUR);
      other.postMessage({ type: 'dataKey', key: await workingKey(), until: Date.now() + 8 * HOUR });
      await tick();
      fetchCalls.length = 0;
      expect((await app.ask({ id: 2, kind: 'status' }))?.result).toMatchObject({ locked: false, owners: [] });
      expect((await app.ask({ id: 3, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked', owner: 'acme' } });
      expect(fetchCalls).toEqual([]);
    });

    test('session mode: memory tokens have no window, but a locked broadcast still drops them', async () => {
      await store.setConfig({ mode: 'session' });
      const app = connect(boot());
      other.postMessage(memMsg(null));
      await tick();
      expect((await app.ask({ id: 1, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: true });
      expect(await owners(app, 2)).toHaveLength(1);
      other.postMessage({ type: 'locked' });
      await tick();
      expect((await app.ask({ id: 3, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked' } });
    });

    test('passphrase mode: memSync after a lock does not leak memory tokens (N1)', async () => {
      const until = await unlockVault();
      const app = connect(boot());
      const seen: unknown[] = [];
      other.onmessage = (e) => seen.push(e.data);
      other.postMessage(memMsg(until));
      await tick();
      expect((await app.ask({ id: 1, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: true });
      await store.clearUnlocked();
      seen.length = 0;
      other.postMessage({ type: 'memSync' });
      await tick();
      expect(seen).toEqual([{ type: 'memState', key: null, until: null, tokens: [] }]);
      await unlockVault();
      expect(await owners(app, 2)).toEqual([]);
      fetchCalls.length = 0;
      expect((await app.ask({ id: 3, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked', owner: 'acme' } });
      expect(fetchCalls).toEqual([]);
    });

    test('passphrase mode while locked: a memToken that arrives while locked is dropped at once (N1)', async () => {
      await store.setConfig({ mode: 'passphrase' });
      const app = connect(boot());
      other.postMessage(memMsg(Date.now() + HOUR));
      await tick();
      await unlockVault();
      expect(await owners(app, 1)).toEqual([]);
      fetchCalls.length = 0;
      expect((await app.ask({ id: 2, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked', owner: 'acme' } });
      expect(fetchCalls).toEqual([]);
    });
  });

  describe('memory-only tokens', () => {
    const mem = (over: Record<string, unknown> = {}) => ({ type: 'memToken', owner: 'Acme', login: 'amy', kind: 'classic', token: 'ghp_MEMSECRET', until: null, ...over });

    test('a memToken broadcast makes the owner usable and appears in status', async () => {
      const app = connect(boot());
      other.postMessage(mem());
      await tick();
      const r = await app.ask({ id: 1, kind: 'op', req: GET_VIEWER });
      expect(r?.result).toMatchObject({ ok: true });
      expect(fetchCalls[0]!.headers['authorization']).toBe('Bearer ghp_MEMSECRET');
      expect(((await app.ask({ id: 2, kind: 'status' }))?.result as { owners: unknown[] }).owners).toEqual([{ owner: 'Acme', login: 'amy', kind: 'classic' }]);
      expect(JSON.stringify(app.inbox)).not.toContain('MEMSECRET');
    });

    test('malformed memToken broadcasts are ignored', async () => {
      const app = connect(boot());
      for (const bad of [mem({ owner: '-bad' }), mem({ owner: 'bad-' }), mem({ owner: 'a--b' }), mem({ kind: 'x' }), mem({ token: '' }), mem({ token: 5 }), mem({ login: 5 }), mem({ until: 'never' }), { ...mem(), extra: 1 }]) other.postMessage(bad);
      await tick();
      const r = await app.ask({ id: 1, kind: 'op', req: GET_VIEWER });
      expect(r?.result).toMatchObject({ ok: false, error: { code: 'locked' } });
    });

    test('a locked broadcast drops memory tokens and emits locked', async () => {
      const app = connect(boot());
      other.postMessage(mem());
      await tick();
      other.postMessage({ type: 'locked' });
      await tick();
      expect(app.inbox).toContainEqual({ kind: 'event', event: 'locked' });
      const r = await app.ask({ id: 1, kind: 'op', req: GET_VIEWER });
      expect(r?.result).toMatchObject({ ok: false, error: { code: 'locked' } });
    });

    test('memRemove drops one owner', async () => {
      const app = connect(boot());
      other.postMessage(mem());
      other.postMessage({ type: 'memRemove', owner: 'acme' });
      await tick();
      expect((await app.ask({ id: 1, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked' } });
    });

    test('F-36: the page asks on load, and answers another page\'s memSync with everything it holds in memory', async () => {
      expect(channel.posted).toContainEqual({ type: 'memSync' });
      const seen: unknown[] = [];
      other.onmessage = (e) => seen.push(e.data);
      connect(boot());
      other.postMessage(mem());
      await tick();
      seen.length = 0;
      other.postMessage({ type: 'memSync' });
      await tick();
      expect(seen).toEqual([{ type: 'memState', key: null, until: null, tokens: [{ owner: 'Acme', login: 'amy', kind: 'classic', token: 'ghp_MEMSECRET', until: null }] }]);
    });
  });

  describe('F-12, R262: writes are limited in the vault, not only in the app', () => {
    const fakeClock = () => {
      let t = 5_000_000;
      return { now: () => t, sleep: async (ms: number) => { t += ms; } };
    };

    test('the vault\'s own limits: a second apart, 20 a minute, and a hold while GitHub asks for a pause', () => {
      expect(VAULT_WRITE_LIMITS).toEqual({ minSpacingMs: 1000, maxPerMinute: 20, holdOnRateLimit: true });
    });

    test('a write still waiting its turn when the vault locks is answered "locked" and never reaches GitHub', async () => {
      await unlockVault();
      await wallet.put('acme', { token: 'github_pat_x', kind: 'fine-grained', login: 'amy' });
      const limiter = new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 20 });
      let release!: () => void;
      const before = limiter.run(() => new Promise<void>((resolve) => { release = resolve; }));
      const app = connect(boot(fakeWindow(), APP, limiter));
      const until = async (done: () => boolean) => {
        for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 0));
        expect(done()).toBe(true);
      };
      const answered = () => app.inbox.find((m) => typeof m === 'object' && m !== null && (m as { id?: number }).id === 1) as VaultResponse | undefined;
      void app.ask({ id: 1, kind: 'op', req: RESOLVE, account: 'amy' });
      await until(() => fetchCalls.length > 0); // the ownership check ran: the write is queued
      await new Promise((r) => setTimeout(r, 0));
      session.lock();
      release();
      await before;
      await until(() => answered() !== undefined);
      expect(answered()!.result).toEqual({ ok: false, error: { code: 'locked', message: 'Your keys are locked. Unlock them to continue.', owner: 'acme' } });
      expect(fetchCalls.filter((x) => x.mutation)).toEqual([]);
    });

    test('after GitHub answers a write with a pause, the next write is refused in the vault and never reaches GitHub', async () => {
      await unlockVault();
      await wallet.put('acme', { token: 'github_pat_x', kind: 'fine-grained', login: 'amy' });
      const c = fakeClock();
      const app = connect(boot(fakeWindow(), APP, new WriteLimiter({ ...VAULT_WRITE_LIMITS, now: c.now, sleep: c.sleep })));
      mutationStatus = 429;
      fetchHeaders = { 'retry-after': '30' };
      const first = await app.ask({ id: 1, kind: 'op', req: RESOLVE, account: 'amy' });
      expect(first?.result).toMatchObject({ ok: false, error: { code: 'rate_limited', retryAfterSec: 30 } });
      const sent = fetchCalls.filter((x) => x.mutation).length;
      expect(sent).toBe(1);
      mutationStatus = null;
      // A page that ignores the answer and writes again straight away (it posts to the port, past the app's own queue).
      const second = await app.ask({ id: 2, kind: 'op', req: RESOLVE, account: 'amy' });
      expect(second?.result).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
      expect((second!.result as { error: { retryAfterSec?: number } }).error.retryAfterSec).toBeGreaterThan(0);
      expect(fetchCalls.filter((x) => x.mutation).length).toBe(sent);
      // reads are not held
      expect((await app.ask({ id: 3, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: true });
    });
  });
});
