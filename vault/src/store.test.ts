import { beforeEach, afterEach, describe, expect, test, vi } from 'vitest';
import { createVaultStore, WipeBlockedError, type TokenRecord, type VaultConfig, type VaultStore } from './store';
import { UNLOCK_WINDOW_MS } from './unlock';
import { createDataKey } from './crypto';

let store: VaultStore;
beforeEach(() => {
  store = createVaultStore();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await store.wipe();
});

/** What the store may hold: a non-extractable working key. */
const workingKey = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
const tokenRec = (owner = 'acme'): TokenRecord => ({
  owner,
  ownerDisplay: owner,
  login: 'a',
  kind: 'classic',
  iv: new Uint8Array(12),
  ct: new ArrayBuffer(16),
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
    const key = await workingKey();
    await store.setUnlocked(key, Date.now() + UNLOCK_WINDOW_MS);
    expect((await store.getUnlocked())?.key).toBeDefined();
    vi.setSystemTime(1_000_000 + UNLOCK_WINDOW_MS - 1);
    expect(await store.getUnlocked()).not.toBeNull();
    vi.setSystemTime(1_000_000 + UNLOCK_WINDOW_MS);
    expect(await store.getUnlocked()).toBeNull();
    // the expired key is dropped, not just hidden
    vi.setSystemTime(1_000_000);
    expect(await store.getUnlocked()).toBeNull();
  });

  test('clearUnlocked locks', async () => {
    await store.setUnlocked(await workingKey(), Date.now() + 1000);
    await store.clearUnlocked();
    expect(await store.getUnlocked()).toBeNull();
  });

  test('setUnlocked refuses an extractable key', async () => {
    const err = await store.setUnlocked(await createDataKey(), Date.now() + 1000).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('bad_key');
    expect(await store.getUnlocked()).toBeNull();
  });

  test('wipe removes config, unlocked key, and all tokens', async () => {
    await store.setConfig({ mode: 'session' });
    await store.setUnlocked(await workingKey(), Date.now() + 1000);
    await store.putToken(tokenRec());
    await store.wipe();
    const fresh = createVaultStore();
    expect(await fresh.getConfig()).toBeNull();
    expect(await fresh.getUnlocked()).toBeNull();
    expect(await fresh.listTokens()).toEqual([]);
  });
});

describe('failing requests', () => {
  test('a failing request rejects once and leaves no unhandled rejection', async () => {
    await store.putToken(tokenRec());
    // make the second put collide: add() on an existing key fails at the request level
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, v: unknown) {
      return this.add(v);
    });
    const proc = (globalThis as unknown as { process: { on(e: string, f: (x: unknown) => void): void; off(e: string, f: (x: unknown) => void): void } }).process;
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    proc.on('unhandledRejection', onUnhandled);
    try {
      await expect(store.putToken(tokenRec())).rejects.toThrow('storage_failed');
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      proc.off('unhandledRejection', onUnhandled);
      put.mockRestore();
    }
    expect(unhandled).toEqual([]);
  });
});

describe('wipe', () => {
  test('succeeds while a second store has the database open, because it closes on versionchange', async () => {
    const other = createVaultStore();
    await other.setConfig({ mode: 'session' });
    await store.getConfig();
    await store.wipe();
    expect(await other.getConfig()).toBeNull(); // really deleted, and `other` reopened cleanly
    await other.wipe();
  });

  test('a connection that refuses to close makes wipe reject with WipeBlockedError', async () => {
    const quick = createVaultStore({ wipeTimeoutMs: 40 });
    await quick.getConfig();
    const stubborn = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('reviewmd-vault');
      r.onsuccess = () => resolve(r.result); // no onversionchange handler: never lets go
      r.onerror = () => reject(new Error('open failed'));
    });
    try {
      await expect(quick.wipe()).rejects.toBeInstanceOf(WipeBlockedError);
    } finally {
      stubborn.close();
    }
    await new Promise((r) => setTimeout(r, 20));
  });
});

describe('commitSetup (one transaction over config and tokens, then memory)', () => {
  test('writes config, keeps the working key in memory, and clears tokens only when asked', async () => {
    await store.putToken(tokenRec());
    const key = await workingKey();
    await store.commitSetup({ config: { mode: 'passphrase', passSalt: 's' }, unlocked: { key, until: Date.now() + 1000 }, wipeTokens: true });
    expect((await store.getConfig())?.mode).toBe('passphrase');
    expect(await store.getUnlocked()).not.toBeNull();
    expect(await store.listTokens()).toEqual([]);
  });

  test('refuses and changes nothing when tokens exist and wipeTokens is false', async () => {
    await store.setConfig({ mode: 'session' });
    await store.putToken(tokenRec());
    const err = await store
      .commitSetup({ config: { mode: 'passphrase' }, unlocked: { key: await workingKey(), until: Date.now() + 1000 }, wipeTokens: false })
      .catch((e: Error) => e);
    expect((err as Error).message).toBe('tokens_present');
    expect((await store.getConfig())?.mode).toBe('session');
    expect(await store.getUnlocked()).toBeNull();
    expect(await store.listTokens()).toHaveLength(1);
  });

  test('a failure inside the transaction leaves config, tokens and the working key unchanged', async () => {
    await store.setConfig({ mode: 'session', persistClassic: true });
    const oldKey = await workingKey();
    await store.setUnlocked(oldKey, Date.now() + 5000);
    await store.putToken(tokenRec());
    // a function cannot be structured-cloned, so writing this config fails after the token clear was queued
    const bad = { mode: 'passphrase', boom() {} } as unknown as VaultConfig;
    await expect(
      store.commitSetup({ config: bad, unlocked: { key: await workingKey(), until: Date.now() + 1000 }, wipeTokens: true }),
    ).rejects.toThrow('storage_failed');
    expect(await store.getConfig()).toEqual({ mode: 'session', persistClassic: true });
    expect((await store.getUnlocked())?.key).toBe(oldKey); // memory follows only a write that worked
    expect(await store.listTokens()).toHaveLength(1);
  });
});

describe('F-4: the working key stays in memory', () => {
  const rawOpen = (version?: number, upgrade?: (db: IDBDatabase) => void) => new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open('reviewmd-vault', version);
    r.onupgradeneeded = () => upgrade?.(r.result);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(new Error('open failed'));
  });

  test('unlocking writes nothing to IndexedDB, and another page with no vault page to ask is locked', async () => {
    await store.setConfig({ mode: 'passphrase', passSalt: 's' });
    await store.setUnlocked(await workingKey(), Date.now() + 60_000);
    expect(await store.getUnlocked()).not.toBeNull();
    await store.getConfig();
    const db = await rawOpen();
    try {
      expect([...db.objectStoreNames].sort()).toEqual(['config', 'tokens']);
    } finally {
      db.close();
    }
    expect(await createVaultStore().getUnlocked()).toBeNull();
  });

  test('a database from before this change loses its saved working key on first run', async () => {
    await store.wipe();
    const old = await rawOpen(1, (db) => {
      db.createObjectStore('config');
      db.createObjectStore('unlocked');
      db.createObjectStore('tokens', { keyPath: 'owner' });
    });
    const key = await workingKey();
    await new Promise<void>((resolve, reject) => {
      const tx = old.transaction(['config', 'unlocked', 'tokens'], 'readwrite');
      tx.objectStore('config').put({ mode: 'passphrase', passSalt: 's' }, 'current');
      tx.objectStore('unlocked').put({ key, until: Date.now() + 60_000 }, 'current');
      tx.objectStore('tokens').put(tokenRec());
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new Error('seed failed'));
    });
    old.close();

    const fresh = createVaultStore();
    expect(await fresh.getUnlocked()).toBeNull();
    expect((await fresh.getConfig())?.mode).toBe('passphrase'); // what was saved on purpose is kept
    expect(await fresh.listTokens()).toHaveLength(1);
    const db = await rawOpen();
    try {
      expect([...db.objectStoreNames].sort()).toEqual(['config', 'tokens']);
    } finally {
      db.close();
    }
  });
});
