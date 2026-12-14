// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { VaultUnavailableError, createVaultGateway, openKeysWindow, type VaultGateway } from './vault-client';

const VAULT = 'https://vault.example';
const APP = 'https://app.example';
const REQ = { op: 'getViewer' as const, pr: { owner: 'acme', repo: 'docs', number: 1 }, vars: {} };

type Posted = { data: unknown; targetOrigin: string; port: MessagePort };
let mount: HTMLElement;
let posted: Posted[];
let vaultSide: MessagePort | null;
let received: { id: number; kind: string; req?: unknown; account?: unknown }[];

/** Stand in for the frame: capture the handshake and keep port2 as "the vault's end". */
function installFrameStub() {
  const iframe = mount.querySelector('iframe')!;
  const win = { postMessage: (data: unknown, targetOrigin: string, transfer: MessagePort[]) => {
    posted.push({ data, targetOrigin, port: transfer[0]! });
    vaultSide = transfer[0]!;
    const mine = transfer[0]!;
    mine.onmessage = (e) => { if (vaultSide === mine) received.push(e.data as { id: number; kind: string }); };
  } };
  Object.defineProperty(iframe, 'contentWindow', { configurable: true, get: () => win });
  return iframe;
}

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const reply = (msg: unknown) => vaultSide!.postMessage(msg);
const FIRST_STATUS = { locked: false, configured: false, owners: [] };

/** Until something on the port matches. Polls; no fixed wait. */
async function waitForReceived(n = 1): Promise<void> {
  await vi.waitFor(() => { if (received.length < n) throw new Error('nothing on the port yet'); }, { timeout: 2000, interval: 2 });
}

/**
 * Mount, fire `load`, and answer the frame's first status (F-37: the gateway is only handed out once the frame has
 * answered). `received` is emptied afterwards, so tests see only what they send.
 */
async function start(extra: { timeoutMs?: number } = {}): Promise<{ gw: VaultGateway; iframe: HTMLIFrameElement }> {
  const p = createVaultGateway({ vaultOrigin: VAULT, appOrigin: APP, mount, ...extra });
  const iframe = installFrameStub();
  iframe.dispatchEvent(new Event('load'));
  await waitForReceived();
  expect(received[0]!.kind).toBe('status');
  reply({ id: received[0]!.id, result: FIRST_STATUS });
  const gw = await p;
  received.length = 0;
  return { gw, iframe };
}

beforeEach(() => {
  mount = document.createElement('div');
  posted = []; received = []; vaultSide = null;
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('vault client', () => {
  test('mounts one hidden sandboxed iframe at the vault gateway and hands over a port after load', async () => {
    const { iframe } = await start();
    expect(mount.querySelectorAll('iframe')).toHaveLength(1);
    expect(iframe.getAttribute('src')).toBe(`${VAULT}/gateway.html`);
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(iframe.getAttribute('title')).toBe('Review-MD key vault');
    expect(iframe.hasAttribute('hidden')).toBe(true);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.data).toEqual({ type: 'rmd-port', v: 2 });
    expect(posted[0]!.targetOrigin).toBe(VAULT);
  });

  test('call sends a fresh id each time and resolves with the matching response', async () => {
    const { gw } = await start();
    const a = gw.call(REQ);
    const b = gw.call(REQ);
    await tick();
    expect(received.map((r) => r.kind)).toEqual(['op', 'op']);
    expect(received[0]!.id).not.toBe(received[1]!.id);
    expect(received[0]!.req).toEqual(REQ);
    reply({ id: received[1]!.id, result: { ok: true, data: { login: 'second', id: 1, avatarUrl: '' } } });
    reply({ id: received[0]!.id, result: { ok: false, error: { code: 'locked', message: 'm', owner: 'acme' } } });
    expect(await a).toEqual({ ok: false, error: { code: 'locked', message: 'm', owner: 'acme' } });
    expect(await b).toMatchObject({ ok: true, data: { login: 'second' } });
  });

  test('R289: an op carries the account it was given, and no account field at all when it was given none', async () => {
    const { gw } = await start();
    void gw.call(REQ, { account: 'octo' });
    void gw.call(REQ);
    await tick();
    expect(received[0]).toMatchObject({ kind: 'op', req: REQ, account: 'octo' });
    expect(Object.keys(received[1]!).sort()).toEqual(['id', 'kind', 'req']);
  });

  test('a request unanswered after 60 s resolves upstream, not a hung promise', async () => {
    const { gw } = await start();
    vi.useFakeTimers();
    const p = gw.call(REQ);
    await vi.advanceTimersByTimeAsync(59_999);
    let settled = false;
    void p.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toMatchObject({ ok: false, error: { code: 'upstream' } });
  });

  test('dispose resolves pending requests as upstream and later calls fail fast', async () => {
    const { gw } = await start();
    const p = gw.call(REQ);
    gw.dispose();
    expect(await p).toMatchObject({ ok: false, error: { code: 'upstream' } });
    expect(await gw.call(REQ)).toMatchObject({ ok: false, error: { code: 'upstream' } });
    expect(mount.querySelector('iframe')).toBeNull();
  });

  test('the frame reloading (its port is gone) fails pending requests', async () => {
    const { gw, iframe } = await start();
    const p = gw.call(REQ);
    iframe.dispatchEvent(new Event('load'));
    expect(await p).toMatchObject({ ok: false, error: { code: 'upstream' } });
    expect(await gw.call(REQ)).toMatchObject({ ok: false, error: { code: 'upstream' } });
  });

  test('status() rejects with VaultUnavailableError when the vault is gone or silent (M1)', async () => {
    const { gw } = await start({ timeoutMs: 40 });
    const slow = gw.status();
    await expect(slow).rejects.toBeInstanceOf(VaultUnavailableError);
    await expect(slow).rejects.toMatchObject({ name: 'VaultUnavailableError', message: expect.not.stringMatching(/token|secret/i) });
    gw.dispose();
    await expect(gw.status()).rejects.toBeInstanceOf(VaultUnavailableError);
  });

  test('a pending status() rejects when the frame goes away (M1)', async () => {
    const { gw, iframe } = await start();
    const s = gw.status();
    iframe.dispatchEvent(new Event('load'));
    await expect(s).rejects.toBeInstanceOf(VaultUnavailableError);
  });

  test('the frame reloading emits a client-side unavailable event, once (M2)', async () => {
    const { gw, iframe } = await start();
    const events: string[] = [];
    gw.onEvent((e) => events.push(e));
    iframe.dispatchEvent(new Event('load'));
    iframe.dispatchEvent(new Event('load'));
    expect(events).toEqual(['unavailable']);
  });

  test('dispose does not emit unavailable (M2)', async () => {
    const { gw } = await start();
    const events: string[] = [];
    gw.onEvent((e) => events.push(e));
    gw.dispose();
    expect(events).toEqual([]);
  });

  test('every failure path removes the iframe (M3)', async () => {
    // frame loaded but has no window
    const p = createVaultGateway({ vaultOrigin: VAULT, appOrigin: APP, mount });
    const iframe = mount.querySelector('iframe')!;
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, get: () => null });
    iframe.dispatchEvent(new Event('load'));
    await expect(p).rejects.toThrow('vault_unavailable');
    expect(mount.querySelector('iframe')).toBeNull();
  });

  test('a frame that never loads is removed after the load timeout (M3)', async () => {
    vi.useFakeTimers();
    const p = createVaultGateway({ vaultOrigin: VAULT, appOrigin: APP, mount });
    const caught = p.catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await caught).toMatchObject({ message: 'vault_unavailable' });
    expect(mount.querySelector('iframe')).toBeNull();
  });

  describe('F-37: a frame that loads but never answers', () => {
    test('the gateway is not handed out until the frame has answered its first status', async () => {
      const p = createVaultGateway({ vaultOrigin: VAULT, appOrigin: APP, mount });
      let handed = false;
      void p.then(() => { handed = true; }, () => {});
      const iframe = installFrameStub();
      iframe.dispatchEvent(new Event('load')); // an error page, a 404 and a refused frame all fire load too
      await waitForReceived();
      await tick();
      expect(handed).toBe(false);
      reply({ id: received[0]!.id, result: FIRST_STATUS });
      const gw = await p;
      expect(handed).toBe(true);
      gw.dispose();
    });

    test('with no answer the gateway fails after the 15 s load timeout, not the 60 s request timeout, and the iframe is removed', async () => {
      vi.useFakeTimers();
      const p = createVaultGateway({ vaultOrigin: VAULT, appOrigin: APP, mount });
      const caught = p.catch((e: Error) => e);
      let settled = false;
      void caught.then(() => { settled = true; });
      const iframe = installFrameStub();
      iframe.dispatchEvent(new Event('load'));
      await vi.advanceTimersByTimeAsync(14_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await caught).toMatchObject({ message: 'vault_unavailable' });
      expect(mount.querySelector('iframe')).toBeNull();
    });

    test('an answer that is not a status does not count', async () => {
      vi.useFakeTimers();
      const p = createVaultGateway({ vaultOrigin: VAULT, appOrigin: APP, mount });
      const caught = p.catch((e: Error) => e);
      const iframe = installFrameStub();
      iframe.dispatchEvent(new Event('load'));
      await vi.advanceTimersByTimeAsync(5);
      reply({ id: received[0]!.id, result: { ok: true, data: 'hello' } });
      reply('hello');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await caught).toMatchObject({ message: 'vault_unavailable' });
      expect(mount.querySelector('iframe')).toBeNull();
    });

    test('the 15 s runs from when the frame was mounted, not from its load event', async () => {
      vi.useFakeTimers();
      const p = createVaultGateway({ vaultOrigin: VAULT, appOrigin: APP, mount });
      const caught = p.catch((e: Error) => e);
      const iframe = installFrameStub();
      await vi.advanceTimersByTimeAsync(10_000);
      iframe.dispatchEvent(new Event('load'));
      await vi.advanceTimersByTimeAsync(5000);
      expect(await caught).toMatchObject({ message: 'vault_unavailable' });
    });
  });

  describe('F-5: lock', () => {
    test('lock() sends a lock request and resolves when the frame answers', async () => {
      const { gw } = await start();
      const p = gw.lock();
      await waitForReceived();
      expect(received).toEqual([{ id: expect.any(Number), kind: 'lock' }]);
      reply({ id: received[0]!.id, result: { locked: true, configured: true, owners: [] } });
      await expect(p).resolves.toBeUndefined();
    });

    test('lock() gives up after 5 s without an answer, so Sign out is never stuck on it', async () => {
      const { gw } = await start();
      vi.useFakeTimers();
      let done = false;
      void gw.lock().then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(4999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
    });

    test('lock() on a gateway that is gone resolves at once', async () => {
      const { gw } = await start();
      gw.dispose();
      await expect(gw.lock()).resolves.toBeUndefined();
    });
  });

  test('status() and events', async () => {
    const { gw } = await start();
    const events: string[] = [];
    const off = gw.onEvent((e) => events.push(e));
    const s = gw.status();
    await tick();
    expect(received[0]!.kind).toBe('status');
    const status = { locked: true, configured: true, owners: [{ owner: 'acme', login: 'amy', kind: 'classic' }] };
    reply({ id: received[0]!.id, result: status });
    expect(await s).toEqual(status);
    reply({ kind: 'event', event: 'locked' });
    reply({ kind: 'event', event: 'bogus' });
    await tick();
    off();
    reply({ kind: 'event', event: 'unlocked' });
    await tick();
    expect(events).toEqual(['locked']);
  });

  test('junk on the port is ignored; a result of the wrong kind becomes upstream', async () => {
    const { gw } = await start();
    const p = gw.call(REQ);
    await tick();
    const id = received[0]!.id;
    reply('junk'); reply({ id: 999, result: { ok: true, data: 1 } }); reply({ id, result: 'x' }); reply({ id: -1, result: {} });
    await tick();
    reply({ id, result: { locked: false, configured: true, owners: [] } }); // a status answering an op
    expect(await p).toMatchObject({ ok: false, error: { code: 'upstream' } });
  });

  test('forged window messages never resolve a request', async () => {
    const { gw, iframe } = await start();
    let settled = false;
    const p = gw.call(REQ).then((r) => { settled = true; return r; });
    await tick();
    const id = received[0]!.id;
    window.dispatchEvent(new MessageEvent('message', { data: { id, result: { ok: true, data: {} } }, origin: VAULT, source: window }));
    window.dispatchEvent(new MessageEvent('message', { data: { id, result: { ok: true, data: {} } }, origin: 'https://evil.example', source: iframe.contentWindow as unknown as Window }));
    await tick();
    expect(settled).toBe(false);
    reply({ id, result: { ok: true, data: {} } });
    await p;
  });

  test('ignores window messages from an opaque-origin Mermaid frame', async () => {
    const { gw } = await start();
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.srcdoc = '';
    document.body.append(frame);
    try {
      const source = frame.contentWindow;
      expect(source).not.toBeNull();
      const onEvent = vi.fn();
      gw.onEvent(onEvent);
      const settled = vi.fn();
      const result = gw.call(REQ).then(settled);
      await tick();
      const id = received[0]!.id;
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'null', source, data: { kind: 'event', event: 'unlocked' },
      }));
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'null', source, data: { id, result: { ok: false, error: { code: 'locked', message: 'Locked' } } },
      }));
      await tick();
      expect(onEvent).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();

      const viewer = { ok: true, data: { login: 'alice', id: 1, avatarUrl: '' } };
      reply({ kind: 'event', event: 'unlocked' });
      reply({ id, result: viewer });
      await result;
      expect(onEvent).toHaveBeenCalledExactlyOnceWith('unlocked');
      expect(settled).toHaveBeenCalledExactlyOnceWith(viewer);
    } finally {
      frame.remove();
      gw.dispose();
    }
  });

  describe('openKeys', () => {
    const open = () => vi.spyOn(window, 'open').mockImplementation(() => null);
    const FEATURES = 'popup,width=520,height=680,noopener,noreferrer';

    test('opens the keys page with from=app, noopener and the owner', async () => {
      const { gw } = await start();
      const spy = open();
      expect(gw.openKeys({ owner: 'Acme-Corp' })).toBeUndefined();
      expect(spy).toHaveBeenCalledWith(`${VAULT}/keys.html#from=app&owner=Acme-Corp`, 'rmd-keys', FEATURES);
    });

    test('adds the PR the user is reviewing', async () => {
      const { gw } = await start();
      const spy = open();
      gw.openKeys({ owner: 'acme', pr: { owner: 'acme', repo: 'my.docs_1', number: 12 } });
      expect(spy).toHaveBeenCalledWith(`${VAULT}/keys.html#from=app&owner=acme&pr=acme/my.docs_1/12`, 'rmd-keys', FEATURES);
      gw.openKeys({ pr: { owner: 'acme', repo: 'docs', number: 3 } });
      expect(spy.mock.calls.at(-1)![0]).toBe(`${VAULT}/keys.html#from=app&pr=acme/docs/3`);
    });

    test('without options, or with invalid parts, those parts are left out', async () => {
      const { gw } = await start();
      const spy = open();
      gw.openKeys();
      gw.openKeys({});
      for (const bad of ['-a', 'a-', 'a--b', '', 'a'.repeat(40), 'a b', 'a&owner=x', '../x']) gw.openKeys({ owner: bad });
      for (const call of spy.mock.calls) expect(call[0]).toBe(`${VAULT}/keys.html#from=app`);
      expect(spy).toHaveBeenCalledTimes(10);
      gw.openKeys({ owner: 'a'.repeat(39) });
      expect(spy.mock.calls.at(-1)![0]).toBe(`${VAULT}/keys.html#from=app&owner=${'a'.repeat(39)}`);
      for (const pr of [{ owner: 'a', repo: '..', number: 1 }, { owner: 'a', repo: 'b', number: 0 }, { owner: 'a/b', repo: 'c', number: 1 }, { owner: 'a', repo: 'b&x=1', number: 1 }, { owner: 'a', repo: 'b', number: 1.5 }]) {
        gw.openKeys({ owner: 'acme', pr });
        expect(spy.mock.calls.at(-1)![0]).toBe(`${VAULT}/keys.html#from=app&owner=acme`);
      }
    });

    test('F-5: signOut adds signout=1, and nothing else about the person', () => {
      const spy = open();
      openKeysWindow(VAULT, { signOut: true });
      expect(spy).toHaveBeenCalledWith(`${VAULT}/keys.html#from=app&signout=1`, 'rmd-keys', FEATURES);
      openKeysWindow(VAULT, { signOut: false, owner: 'acme' });
      expect(spy.mock.calls.at(-1)![0]).toBe(`${VAULT}/keys.html#from=app&owner=acme`);
    });

    test('openKeysWindow works without a gateway, so a click can open it before the vault has loaded', () => {
      const spy = open();
      openKeysWindow(`${VAULT}/`, { owner: 'acme' });
      expect(spy).toHaveBeenCalledWith(`${VAULT}/keys.html#from=app&owner=acme`, 'rmd-keys', FEATURES);
    });
  });
});
