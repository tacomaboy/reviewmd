import { beforeEach, afterEach, describe, expect, test, vi } from 'vitest';
import { createVaultStore, type VaultStore } from './store';
import { UNLOCK_WINDOW_MS } from './unlock';
import { createDataKey } from './crypto';

let store: VaultStore;
beforeEach(() => {
  store = createVaultStore();
});
afterEach(async () => {
  vi.useRealTimers();
  await store.wipe();
});

describe('store', () => {
  test('window is eight hours', () => {
    expect(UNLOCK_WINDOW_MS).toBe(8 * 60 * 60 * 1000);
  });

  test('config round trips and starts empty', async () => {
    expect(await store.getConfig()).toBeNull();
    await store.setConfig({ mode: 'passphrase', passSalt: 'abc', wrappedDataKey: new Uint8Array([1, 2, 3]).buffer });
    const c = await store.getConfig();
    expect(c?.mode).toBe('passphrase');
    expect(new Uint8Array(c!.wrappedDataKey!)).toEqual(new Uint8Array([1, 2, 3]));
  });

  test('unlocked key expires after UNLOCK_WINDOW_MS and getUnlocked returns null', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const key = await createDataKey();
    await store.setUnlocked(key, Date.now() + UNLOCK_WINDOW_MS);
    expect((await store.getUnlocked())?.key).toBeDefined();
    vi.setSystemTime(1_000_000 + UNLOCK_WINDOW_MS - 1);
    expect(await store.getUnlocked()).not.toBeNull();
    vi.setSystemTime(1_000_000 + UNLOCK_WINDOW_MS);
    expect(await store.getUnlocked()).toBeNull();
    // the expired record is deleted, not just hidden
    vi.setSystemTime(1_000_000);
    expect(await store.getUnlocked()).toBeNull();
  });

  test('clearUnlocked locks', async () => {
    await store.setUnlocked(await createDataKey(), Date.now() + 1000);
    await store.clearUnlocked();
    expect(await store.getUnlocked()).toBeNull();
  });

  test('wipe removes config, unlocked key, and all tokens', async () => {
    await store.setConfig({ mode: 'session' });
    await store.setUnlocked(await createDataKey(), Date.now() + 1000);
    await store.putToken({ owner: 'acme', ownerDisplay: 'Acme', login: 'a', kind: 'classic', iv: new Uint8Array(12), ct: new ArrayBuffer(16) });
    await store.wipe();
    const fresh = createVaultStore();
    expect(await fresh.getConfig()).toBeNull();
    expect(await fresh.getUnlocked()).toBeNull();
    expect(await fresh.listTokens()).toEqual([]);
  });
});
