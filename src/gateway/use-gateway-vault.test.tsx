// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { VaultStatus } from '../../shared/vault-protocol';
import { getMode, getPrefs, setMode, setPrefs } from '../storage/prefs';
import { RecentPrs } from '../storage/recent-prs';
import type { VaultClientEvent } from './vault-client';
import { useGateway, type GatewayState } from './use-gateway';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const pr = (n: number) => ({ owner: 'a', repo: 'b', number: n });

type Fake = {
  disposed: number;
  /** What happened to the gateway, in order: 'lock' and 'dispose'. */
  log: string[];
  /** Left unset, lock() answers at once. Set, it waits for this. */
  lockGate?: Promise<void>;
  status: () => Promise<VaultStatus>;
  emit(e: VaultClientEvent): void;
  call: ReturnType<typeof vi.fn>;
};
const created: Fake[] = [];
let nextStatus: () => Promise<VaultStatus>;
let failCreate = false;

vi.mock('./vault-client', async () => {
  const actual = await vi.importActual<typeof import('./vault-client')>('./vault-client');
  return {
    ...actual,
    createVaultGateway: vi.fn(async () => {
      if (failCreate) throw new Error('no frame');
      const listeners = new Set<(e: VaultClientEvent) => void>();
      const fake: Fake = {
        disposed: 0,
        log: [],
        status: () => nextStatus(),
        emit: (e) => { for (const cb of [...listeners]) cb(e); },
        call: vi.fn(async () => ({ ok: true, data: { login: 'x', id: 1, avatarUrl: 'u' } })),
      };
      created.push(fake);
      return {
        call: fake.call,
        status: () => fake.status(),
        openKeys() {},
        onEvent(cb: (e: VaultClientEvent) => void) { listeners.add(cb); return () => { listeners.delete(cb); }; },
        async lock() { fake.log.push('lock'); await fake.lockGate; },
        dispose() { fake.disposed++; fake.log.push('dispose'); },
      };
    }),
  };
});

const STATUS: VaultStatus = { configured: true, locked: false, owners: [{ owner: 'acme', login: 'octo', kind: 'classic' }] };
let host: HTMLElement;
let root: Root;
let state: GatewayState;
function Probe() { state = useGateway(); return null; }
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => {
  localStorage.clear(); created.length = 0; failCreate = false;
  nextStatus = async () => STATUS;
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  setMode('vault');
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

async function mountVault() { await act(async () => { root.render(<Probe />); }); await settle(); }

describe('useGateway (your own key)', () => {
  test('a vault event keeps the same gateway object and updates only the vault status', async () => {
    await mountVault();
    expect(state).toMatchObject({ phase: 'ready', mode: 'vault', userKey: 'vault' });
    const first = state.gateway;
    expect(first).not.toBeNull();
    nextStatus = async () => ({ ...STATUS, locked: true });
    await act(async () => { created[0]!.emit('unlocked'); });
    await settle();
    expect(state.vault).toMatchObject({ locked: true });
    expect(state.gateway).toBe(first);
  });

  test('a write waiting through a vault event is not respaced: the gateway identity stays the same', async () => {
    await mountVault();
    const g = state.gateway!;
    const req = { op: 'replyToThread' as const, pr: pr(1), vars: { threadId: 'T', body: 'b', expectedPending: false } };
    const p = g.call(req);
    await act(async () => { created[0]!.emit('unlocked'); });
    await settle();
    expect(state.gateway).toBe(g);
    await act(async () => { await p; });
  });

  test('R289: the gateway sends the account a write was given, kept while it waits through a key change; a write given none carries none', async () => {
    await mountVault();
    const fake = created[0]!;
    let release!: () => void;
    fake.call.mockImplementationOnce(() => new Promise((r) => { release = () => r({ ok: true, data: {} }); }));
    const req = (threadId: string) => ({ op: 'resolveThread' as const, pr: { owner: 'acme', repo: 'docs', number: 1 }, vars: { threadId } });
    let a!: Promise<unknown>, b!: Promise<unknown>;
    await act(async () => { a = state.gateway!.call(req('A'), { account: 'octo' }); b = state.gateway!.call(req('B'), { account: 'octo' }); });
    nextStatus = async () => ({ ...STATUS, owners: [{ owner: 'acme', login: 'bob', kind: 'fine-grained' }] });
    await act(async () => { fake.emit('keysChanged'); });
    await settle();
    release();
    await act(async () => { await a; await b; }); // B goes out a second after A, as the queue spaces writes
    await act(async () => { await state.gateway!.call(req('C')); }); // nothing from the page: the vault refuses it
    expect(fake.call.mock.calls.map((c) => [c[0].vars.threadId, c[1]])).toEqual([['A', { account: 'octo' }], ['B', { account: 'octo' }], ['C', undefined]]);
  });

  test('"unavailable" disposes the gateway and offers Try again; Try again makes a new one and disposes nothing twice', async () => {
    await mountVault();
    await act(async () => { created[0]!.emit('unavailable'); });
    expect(state).toMatchObject({ phase: 'vault-unavailable', gateway: null });
    expect(created[0]!.disposed).toBe(1);
    await act(async () => { state.retry(); });
    await settle();
    expect(created).toHaveLength(2);
    expect(created[0]!.disposed).toBeGreaterThanOrEqual(1);
    expect(state.phase).toBe('ready');
    act(() => root.unmount());
    expect(created[1]!.disposed).toBe(1);
    root = createRoot(host);
  });

  test('a status that cannot be read is vault-unavailable, with the frame disposed (no leaked iframe)', async () => {
    nextStatus = async () => { throw new Error('gone'); };
    await mountVault();
    expect(state.phase).toBe('vault-unavailable');
    expect(created[0]!.disposed).toBe(1);
  });

  test('sign out in vault mode clears this app\'s data for "vault" only, keeps other users, disposes the gateway, and says keys remain', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 401 })); // after sign-out the app checks the GitHub sign-in again
    RecentPrs.add('vault', pr(1)); RecentPrs.add('gh:8', pr(2));
    setPrefs('vault', { showResolved: true }); setPrefs('gh:8', { showResolved: true });
    await mountVault();
    await act(async () => { await state.signOut(); });
    expect(RecentPrs.list('vault')).toEqual([]);
    expect(getPrefs('vault')).toEqual({ showResolved: false });
    expect(RecentPrs.list('gh:8')).toEqual([pr(2)]);
    expect(localStorage.getItem('rmd:prefs:gh:8')).not.toBeNull();
    expect(getMode()).toBeNull();
    expect(created[0]!.disposed).toBeGreaterThanOrEqual(1);
    expect(state).toMatchObject({ phase: 'signed-out', gateway: null, userKey: null, notice: 'vault-keys-remain' });
  });

  test('F-5: Sign out locks the vault first, and only then lets go of the gateway', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 401 }));
    await mountVault();
    let release!: () => void;
    created[0]!.lockGate = new Promise<void>((r) => { release = r; });
    let finished = false;
    let signingOut!: Promise<void>;
    await act(async () => { signingOut = state.signOut().then(() => { finished = true; }); });
    // the vault has been asked to lock, and the frame that must do it is still there
    expect(created[0]!.log).toEqual(['lock']);
    expect(finished).toBe(false);
    expect(state.phase).toBe('ready');
    await act(async () => { release(); await signingOut; });
    expect(created[0]!.log.slice(0, 2)).toEqual(['lock', 'dispose']);
    expect(state).toMatchObject({ phase: 'signed-out', gateway: null, notice: 'vault-keys-remain' });
    expect(getMode()).toBeNull();
  });

  describe('F-8: the keys were erased in the Keys window', () => {
    const ERASED: VaultStatus = { configured: false, locked: false, owners: [] };

    test('recent PRs, settings and the own-key mode go, the app signs out, and other people\'s data stays', async () => {
      vi.stubGlobal('fetch', async () => new Response('{}', { status: 401 }));
      RecentPrs.add('vault', pr(1)); RecentPrs.add('gh:8', pr(2));
      setPrefs('vault', { showResolved: true }); setPrefs('gh:8', { showResolved: true });
      await mountVault();
      expect(state).toMatchObject({ phase: 'ready', mode: 'vault' });
      // "Sign out and erase my keys" in the Keys window: the frame reports locked and keysChanged, and the status is now empty
      nextStatus = async () => ERASED;
      await act(async () => { created[0]!.emit('locked'); created[0]!.emit('keysChanged'); });
      await settle();
      expect(RecentPrs.list('vault')).toEqual([]);
      expect(getPrefs('vault')).toEqual({ showResolved: false });
      expect(getMode()).toBeNull();
      expect(state).toMatchObject({ phase: 'signed-out', gateway: null, userKey: null, vault: null, notice: 'vault-erased' });
      expect(created[0]!.disposed).toBeGreaterThanOrEqual(1);
      expect(RecentPrs.list('gh:8')).toEqual([pr(2)]);
      expect(getPrefs('gh:8')).toEqual({ showResolved: true });
    });

    test('a vault that was never set up keeps the app in own-key mode (so the first key can be added), with nothing left from before', async () => {
      RecentPrs.add('vault', pr(1)); // left behind by someone who erased their keys with no app tab open
      nextStatus = async () => ERASED;
      await mountVault();
      expect(state).toMatchObject({ phase: 'ready', mode: 'vault', vault: ERASED });
      expect(getMode()).toBe('vault');
      expect(RecentPrs.list('vault')).toEqual([]);
      // setting up and adding a key afterwards works as before
      nextStatus = async () => STATUS;
      await act(async () => { created[0]!.emit('keysChanged'); });
      await settle();
      expect(state).toMatchObject({ phase: 'ready', mode: 'vault', vault: STATUS });
    });

    test('locking, or removing the last key, is not an erase: nothing is cleared', async () => {
      RecentPrs.add('vault', pr(1));
      await mountVault();
      nextStatus = async () => ({ configured: true, locked: true, owners: [] });
      await act(async () => { created[0]!.emit('locked'); });
      await settle();
      expect(state).toMatchObject({ phase: 'ready', mode: 'vault' });
      expect(RecentPrs.list('vault')).toEqual([pr(1)]);
      expect(getMode()).toBe('vault');
    });
  });

  test('chooseVault stores the mode and starts a vault gateway', async () => {
    localStorage.clear();
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 401 }));
    await mountVault();
    expect(state.phase).toBe('signed-out');
    expect(created).toHaveLength(0);
    await act(async () => { state.chooseVault(); });
    await settle();
    expect(getMode()).toBe('vault');
    expect(created).toHaveLength(1);
    expect(state).toMatchObject({ phase: 'ready', mode: 'vault' });
    vi.unstubAllGlobals();
  });
});
