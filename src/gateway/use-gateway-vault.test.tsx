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
        dispose() { fake.disposed++; },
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
