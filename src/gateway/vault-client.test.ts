// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createVaultGateway, type VaultGateway } from './vault-client';

const VAULT = 'https://vault.example';
const APP = 'https://app.example';
const REQ = { op: 'getViewer' as const, pr: { owner: 'acme', repo: 'docs', number: 1 }, vars: {} };

type Posted = { data: unknown; targetOrigin: string; port: MessagePort };
let mount: HTMLElement;
let posted: Posted[];
let vaultSide: MessagePort | null;
let received: { id: number; kind: string; req?: unknown }[];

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

async function start(extra: { timeoutMs?: number } = {}): Promise<{ gw: VaultGateway; iframe: HTMLIFrameElement }> {
  const p = createVaultGateway({ vaultOrigin: VAULT, appOrigin: APP, mount, ...extra });
  const iframe = installFrameStub();
  iframe.dispatchEvent(new Event('load'));
  return { gw: await p, iframe };
}
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const reply = (msg: unknown) => vaultSide!.postMessage(msg);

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
    expect(iframe.getAttribute('title')).toBe('ReviewMD key vault');
    expect(iframe.hasAttribute('hidden')).toBe(true);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.data).toEqual({ type: 'rmd-port', v: 1 });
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

  describe('openKeys', () => {
    const open = () => vi.spyOn(window, 'open').mockImplementation(() => null);

    test('opens the keys page with from=app, noopener and the owner', async () => {
      const { gw } = await start();
      const spy = open();
      expect(gw.openKeys('Acme-Corp')).toBeUndefined();
      expect(spy).toHaveBeenCalledWith(`${VAULT}/keys.html#from=app&owner=Acme-Corp`, 'rmd-keys', 'popup,width=520,height=680,noopener,noreferrer');
    });

    test('without an owner, or with an invalid one, the owner is left out', async () => {
      const { gw } = await start();
      const spy = open();
      gw.openKeys();
      for (const bad of ['-a', 'a-', 'a--b', '', 'a'.repeat(40), 'a b', 'a&owner=x', '../x']) gw.openKeys(bad);
      for (const call of spy.mock.calls) expect(call[0]).toBe(`${VAULT}/keys.html#from=app`);
      expect(spy).toHaveBeenCalledTimes(9);
      gw.openKeys('a'.repeat(39));
      expect(spy.mock.calls.at(-1)![0]).toBe(`${VAULT}/keys.html#from=app&owner=${'a'.repeat(39)}`);
    });
  });
});
