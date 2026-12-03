import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { startGatewayFrame, type FrameWindow } from './gateway-frame';
import { createVaultStore, type VaultStore } from './store';
import { createWallet, type Wallet } from './wallet';
import type { VaultResponse } from '../../shared/vault-protocol';

const APP = 'https://app.example';
const PR = { owner: 'acme', repo: 'docs', number: 7 };
const GET_VIEWER = { op: 'getViewer', pr: PR, vars: {} };

/** In-process stand-in for BroadcastChannel: every channel with the same name sees the others' posts. */
class Hub {
  private chans = new Set<FakeChannel>();
  create(name: string): FakeChannel { return new FakeChannel(this, name); }
  add(c: FakeChannel) { this.chans.add(c); }
  remove(c: FakeChannel) { this.chans.delete(c); }
  deliver(from: FakeChannel, data: unknown) {
    for (const c of this.chans) if (c !== from && c.name === from.name) queueMicrotask(() => c.onmessage?.({ data } as MessageEvent));
  }
}
class FakeChannel {
  onmessage: ((e: MessageEvent) => void) | null = null;
  constructor(private hub: Hub, readonly name: string) { hub.add(this); }
  postMessage(data: unknown) { this.hub.deliver(this, data); }
  close() { this.hub.remove(this); }
}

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

let store: VaultStore;
let wallet: Wallet;
let hub: Hub;
let fetchCalls: { url: string; headers: Record<string, string> }[];
let fetchStatus: number;
const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  fetchCalls.push({ url: String(input), headers: Object.fromEntries([...new Headers(init?.headers).entries()].map(([k, v]) => [k.toLowerCase(), v])) });
  if (fetchStatus === 200) return new Response(JSON.stringify({ data: { viewer: { login: 'amy', databaseId: 1, avatarUrl: 'https://x/y' } } }), { status: 200, headers: { 'content-type': 'application/json' } });
  return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: fetchStatus, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

async function unlockVault(): Promise<void> {
  await store.setConfig({ mode: 'passphrase' });
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  await store.setUnlocked(key, Date.now() + 3_600_000);
}

function boot(w = fakeWindow(), appOrigin = APP) {
  const handle = startGatewayFrame({
    win: w.win, appOrigin, store, wallet, fetch: fakeFetch, createChannel: (n) => hub.create(n) as unknown as BroadcastChannel,
  });
  return { ...w, handle };
}

/** Do the handshake; returns the app's end of the port with a response/event inbox. */
function connect(f: ReturnType<typeof boot>) {
  const ch = new MessageChannel();
  const inbox: unknown[] = [];
  ch.port2.onmessage = (e) => inbox.push(e.data);
  f.post({ type: 'rmd-port', v: 1 }, { ports: [ch.port1] });
  const ask = async (msg: unknown): Promise<VaultResponse | undefined> => {
    const before = inbox.length;
    ch.port2.postMessage(msg);
    await tick();
    return inbox.length > before ? (inbox[inbox.length - 1] as VaultResponse) : undefined;
  };
  return { ask, inbox, close: () => { ch.port1.close(); ch.port2.close(); } };
}

beforeEach(async () => {
  store = createVaultStore();
  await store.wipe();
  store = createVaultStore();
  wallet = createWallet(store);
  hub = new Hub();
  fetchCalls = [];
  fetchStatus = 200;
});
afterEach(async () => { await store.wipe(); });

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
      f.post({ type: 'rmd-port', v: 1 }, { origin: b.origin, ...('source' in b ? { source: b.source } : {}), ports: chs.slice(0, b.ports ?? 1).map((c) => c.port1) });
      chs[0]!.port2.postMessage({ id: 1, kind: 'status' });
      await tick();
      expect(inbox).toEqual([]);
    }
    // a good handshake still works afterwards (bad attempts did not use up the one slot)
    const app = connect(f);
    expect((await app.ask({ id: 1, kind: 'status' }))?.id).toBe(1);
  });

  test('ignores a second rmd-port message after one was accepted, and wrong version', async () => {
    const f = boot();
    const first = connect(f);
    const second = connect(f);
    expect((await first.ask({ id: 1, kind: 'status' }))?.id).toBe(1);
    expect(await second.ask({ id: 1, kind: 'status' })).toBeUndefined();
    const f2 = boot();
    const ch = new MessageChannel();
    const inbox: unknown[] = [];
    ch.port2.onmessage = (e) => inbox.push(e.data);
    f2.post({ type: 'rmd-port', v: 2 }, { ports: [ch.port1] });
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

  test('forwards unlocked / keysChanged / locked broadcasts as port events', async () => {
    const app = connect(boot());
    const other = hub.create('rmd-vault');
    for (const type of ['unlocked', 'keysChanged', 'locked']) other.postMessage({ type });
    other.postMessage({ type: 'bogus' });
    other.postMessage('nope');
    await tick();
    expect(app.inbox).toEqual([
      { kind: 'event', event: 'unlocked' }, { kind: 'event', event: 'keysChanged' }, { kind: 'event', event: 'locked' },
    ]);
  });

  test('emits locked when an unlocked key has expired on use', async () => {
    await store.setConfig({ mode: 'passphrase' });
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await store.setUnlocked(key, Date.now() + 3_600_000);
    await wallet.put('acme', { token: 'github_pat_x', kind: 'fine-grained', login: 'amy' });
    const app = connect(boot());
    expect((await app.ask({ id: 1, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: true });
    await store.clearUnlocked(); // what an expiry does on the next read
    const r = await app.ask({ id: 2, kind: 'op', req: GET_VIEWER });
    expect(r?.result).toMatchObject({ ok: false, error: { code: 'locked', owner: 'acme' } });
    expect(app.inbox).toContainEqual({ kind: 'event', event: 'locked' });
  });

  test('seeds the unlocked state at start, so a key that expires before the first op still emits locked (M4)', async () => {
    await unlockVault();
    await wallet.put('acme', { token: 'github_pat_x', kind: 'fine-grained', login: 'amy' });
    const app = connect(boot());
    await tick();
    await store.clearUnlocked();
    const r = await app.ask({ id: 1, kind: 'op', req: GET_VIEWER });
    expect(r?.result).toMatchObject({ ok: false, error: { code: 'locked', owner: 'acme' } });
    expect(app.inbox).toContainEqual({ kind: 'event', event: 'locked' });
  });

  test('normalises the configured origin: a trailing slash or path still matches (M7)', async () => {
    for (const configured of [`${APP}/`, `${APP}/some/path`]) {
      const app = connect(boot(fakeWindow(), configured));
      expect((await app.ask({ id: 1, kind: 'status' }))?.id).toBe(1);
    }
    expect(boot(fakeWindow(), 'not a url').handle.started).toBe(false);
  });

  describe('memory tokens follow the unlock window (R57, I1)', () => {
    const memMsg = { type: 'memToken', owner: 'Acme', login: 'amy', kind: 'classic', token: 'ghp_MEMSECRET' };
    const owners = async (app: ReturnType<typeof connect>, id: number) => ((await app.ask({ id, kind: 'status' }))?.result as { owners: unknown[] }).owners;

    test('passphrase mode: a memory token stops working after clearUnlocked and leaves status', async () => {
      await unlockVault();
      const app = connect(boot());
      hub.create('rmd-vault').postMessage(memMsg);
      await tick();
      expect((await app.ask({ id: 1, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: true });
      expect(await owners(app, 2)).toHaveLength(1);
      await store.clearUnlocked();
      fetchCalls.length = 0;
      expect(await owners(app, 3)).toEqual([]);
      expect((await app.ask({ id: 4, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked', owner: 'acme' } });
      expect(fetchCalls).toEqual([]);
      // the Map was dropped, so a later unlock does not resurrect it
      await unlockVault();
      expect(await owners(app, 5)).toEqual([]);
    });

    test('passphrase mode: a memory token stops working when the window expires', async () => {
      await store.setConfig({ mode: 'passphrase' });
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await store.setUnlocked(key, Date.now() + 150);
      const app = connect(boot());
      hub.create('rmd-vault').postMessage(memMsg);
      await tick();
      expect((await app.ask({ id: 1, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: true });
      await tick(250);
      expect((await app.ask({ id: 2, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked' } });
      expect(await owners(app, 3)).toEqual([]);
    });

    test('session mode: memory tokens ignore the unlock window but a locked broadcast still drops them', async () => {
      await store.setConfig({ mode: 'session' });
      const app = connect(boot());
      const other = hub.create('rmd-vault');
      other.postMessage(memMsg);
      await tick();
      expect((await app.ask({ id: 1, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: true });
      expect(await owners(app, 2)).toHaveLength(1);
      other.postMessage({ type: 'locked' });
      await tick();
      expect((await app.ask({ id: 3, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked' } });
    });

    test('passphrase mode: memSync after clearUnlocked does not leak memory tokens (N1)', async () => {
      await unlockVault();
      const app = connect(boot());
      const spy = hub.create('rmd-vault');
      const seen: unknown[] = [];
      spy.onmessage = (e) => seen.push(e.data);
      spy.postMessage(memMsg);
      await tick();
      expect((await app.ask({ id: 1, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: true });
      await store.clearUnlocked();
      seen.length = 0;
      spy.postMessage({ type: 'memSync' });
      await tick();
      expect(seen.filter((m) => (m as { type?: string }).type === 'memToken')).toEqual([]);
      await unlockVault();
      expect(await owners(app, 2)).toEqual([]);
      fetchCalls.length = 0;
      expect((await app.ask({ id: 3, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked', owner: 'acme' } });
      expect(fetchCalls).toEqual([]);
    });

    test('passphrase mode while locked: a memToken that arrives while locked is dropped at once (N1)', async () => {
      await store.setConfig({ mode: 'passphrase' });
      const app = connect(boot());
      hub.create('rmd-vault').postMessage(memMsg);
      await tick();
      await unlockVault();
      expect(await owners(app, 1)).toEqual([]);
      fetchCalls.length = 0;
      expect((await app.ask({ id: 2, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked', owner: 'acme' } });
      expect(fetchCalls).toEqual([]);
    });
  });

  describe('memory-only tokens', () => {
    const mem = (over: Record<string, unknown> = {}) => ({ type: 'memToken', owner: 'Acme', login: 'amy', kind: 'classic', token: 'ghp_MEMSECRET', ...over });

    test('a memToken broadcast makes the owner usable and appears in status', async () => {
      const app = connect(boot());
      hub.create('rmd-vault').postMessage(mem());
      await tick();
      const r = await app.ask({ id: 1, kind: 'op', req: GET_VIEWER });
      expect(r?.result).toMatchObject({ ok: true });
      expect(fetchCalls[0]!.headers['authorization']).toBe('Bearer ghp_MEMSECRET');
      expect(((await app.ask({ id: 2, kind: 'status' }))?.result as { owners: unknown[] }).owners).toEqual([{ owner: 'Acme', login: 'amy', kind: 'classic' }]);
      expect(JSON.stringify(app.inbox)).not.toContain('MEMSECRET');
    });

    test('malformed memToken broadcasts are ignored', async () => {
      const app = connect(boot());
      const other = hub.create('rmd-vault');
      for (const bad of [mem({ owner: '-bad' }), mem({ owner: 'bad-' }), mem({ owner: 'a--b' }), mem({ kind: 'x' }), mem({ token: '' }), mem({ token: 5 }), mem({ login: 5 }), { ...mem(), extra: 1 }]) other.postMessage(bad);
      await tick();
      const r = await app.ask({ id: 1, kind: 'op', req: GET_VIEWER });
      expect(r?.result).toMatchObject({ ok: false, error: { code: 'locked' } });
    });

    test('a locked broadcast drops memory tokens and emits locked', async () => {
      const app = connect(boot());
      const other = hub.create('rmd-vault');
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
      const other = hub.create('rmd-vault');
      other.postMessage(mem());
      other.postMessage({ type: 'memRemove', owner: 'acme' });
      await tick();
      expect((await app.ask({ id: 1, kind: 'op', req: GET_VIEWER }))?.result).toMatchObject({ ok: false, error: { code: 'locked' } });
    });

    test('posts memSync on load and answers another frame\'s memSync with its memory tokens', async () => {
      const seen: unknown[] = [];
      const spy = hub.create('rmd-vault');
      spy.onmessage = (e) => seen.push(e.data);
      const f = boot();
      await tick();
      expect(seen).toContainEqual({ type: 'memSync' });
      connect(f);
      spy.postMessage(mem());
      await tick();
      seen.length = 0;
      spy.postMessage({ type: 'memSync' });
      await tick();
      expect(seen).toContainEqual({ type: 'memToken', owner: 'Acme', login: 'amy', kind: 'classic', token: 'ghp_MEMSECRET' });
    });
  });
});
