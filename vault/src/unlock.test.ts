import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createVaultStore, type VaultStore } from './store';
import { lock, setUpPasskey, setUpPassphrase, setUpSession, unlockWithPasskey, unlockWithPassphrase, UnlockError, UNLOCK_WINDOW_MS } from './unlock';
import type { PrfProvider } from './prf';
import { decryptToken, encryptToken } from './crypto';
import { PrfUnsupportedError } from './prf';
import { createWallet } from './wallet';

let store: VaultStore;
beforeEach(() => { store = createVaultStore(); });
afterEach(async () => { await store.wipe(); });

function fakePrf(out = 1): PrfProvider {
  return {
    isSupported: async () => true,
    register: async () => ({ credentialId: 'Y3JlZA', prfSalt: 'c2FsdHNhbHRzYWx0c2FsdHNhbHRzYWx0c2FsdHNhbHQ' }),
    evaluate: async () => new Uint8Array(32).fill(out).buffer,
  };
}

describe('passphrase', () => {
  test('set up then lock then unlock', async () => {
    await setUpPassphrase('hunter2 hunter2', store);
    const cfg = await store.getConfig();
    expect(cfg?.mode).toBe('passphrase');
    expect(cfg?.wrappedDataKey).toBeDefined();
    const u = await store.getUnlocked();
    expect(u?.key.extractable).toBe(false);
    expect(u!.until).toBeGreaterThan(Date.now() + UNLOCK_WINDOW_MS - 5000);
    const sealed = await encryptToken(u!.key, 'tok');
    await lock(store, createWallet(store));
    expect(await store.getUnlocked()).toBeNull();
    await unlockWithPassphrase('hunter2 hunter2', store);
    expect(await store.getUnlocked()).not.toBeNull();
    expect(sealed.iv.byteLength).toBe(12);
    // the re-unwrapped working key opens what was sealed before the lock
    expect(await decryptToken((await store.getUnlocked())!.key, sealed)).toBe('tok');
  });

  test('wrong passphrase throws UnlockError and changes no stored state', async () => {
    await setUpPassphrase('right one', store);
    await lock(store, createWallet(store));
    const before = await store.getConfig();
    await expect(unlockWithPassphrase('wrong one', store)).rejects.toBeInstanceOf(UnlockError);
    expect(await store.getUnlocked()).toBeNull();
    expect(await store.getConfig()).toEqual(before);
  });

  test('unlock window is fixed: re-reading does not extend it', async () => {
    await setUpPassphrase('pw pw pw', store);
    const a = (await store.getUnlocked())!.until;
    const b = (await store.getUnlocked())!.until;
    expect(a).toBe(b);
  });

  test('uses a 16-byte salt', async () => {
    await setUpPassphrase('pw pw pw', store);
    const salt = (await store.getConfig())!.passSalt!;
    expect(atob(salt.replace(/-/g, '+').replace(/_/g, '/')).length).toBe(16);
  });

  test('unlock without setup or in the wrong mode throws UnlockError', async () => {
    await expect(unlockWithPassphrase('x', store)).rejects.toBeInstanceOf(UnlockError);
    await setUpSession(store);
    await expect(unlockWithPassphrase('x', store)).rejects.toBeInstanceOf(UnlockError);
  });
});

describe('passkey', () => {
  test('set up, lock, unlock', async () => {
    await setUpPasskey(fakePrf(), store);
    const cfg = await store.getConfig();
    expect(cfg).toMatchObject({ mode: 'passkey', credentialId: 'Y3JlZA' });
    await lock(store, createWallet(store));
    await unlockWithPasskey(fakePrf(), store);
    expect(await store.getUnlocked()).not.toBeNull();
  });

  test('a different PRF output fails with UnlockError and no state change', async () => {
    await setUpPasskey(fakePrf(1), store);
    await lock(store, createWallet(store));
    await expect(unlockWithPasskey(fakePrf(2), store)).rejects.toBeInstanceOf(UnlockError);
    expect(await store.getUnlocked()).toBeNull();
  });
});

describe('session and mode switching', () => {
  test('session mode stores no wrapped key and no unlocked key', async () => {
    await setUpSession(store);
    expect(await store.getConfig()).toEqual({ mode: 'session' });
    expect(await store.getUnlocked()).toBeNull();
  });

  test('switching mode with stored tokens needs wipeTokens: true', async () => {
    await setUpPassphrase('pw pw pw', store);
    const key = (await store.getUnlocked())!.key;
    const s = await encryptToken(key, 't');
    await store.putToken({ owner: 'acme', ownerDisplay: 'Acme', login: 'l', kind: 'fine-grained', ...s });
    const before = await store.getConfig();
    await expect(setUpPassphrase('other other', store)).rejects.toBeInstanceOf(UnlockError);
    await expect(setUpSession(store)).rejects.toBeInstanceOf(UnlockError);
    expect(await store.getConfig()).toEqual(before);
    expect(await store.listTokens()).toHaveLength(1);
    await setUpSession(store, { wipeTokens: true });
    expect(await store.listTokens()).toHaveLength(0);
    expect((await store.getConfig())?.mode).toBe('session');
  });

  test('re-setup without tokens needs no flag and uses a new data key', async () => {
    await setUpPassphrase('pw pw pw', store);
    const w1 = new Uint8Array((await store.getConfig())!.wrappedDataKey!);
    await setUpPassphrase('pw pw pw', store);
    expect(new Uint8Array((await store.getConfig())!.wrappedDataKey!)).not.toEqual(w1);
  });
});

describe('unlock failures are UnlockErrors with generic messages', () => {
  const codeOf = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as UnlockError);
  const prfThrowing = (err: unknown): PrfProvider => ({ ...fakePrf(), evaluate: async () => { throw err; } });

  test('a cancelled passkey prompt is cancelled', async () => {
    await setUpPasskey(fakePrf(), store);
    await lock(store, createWallet(store));
    const e = await codeOf(unlockWithPasskey(prfThrowing(new DOMException('secret detail', 'NotAllowedError')), store));
    expect(e).toBeInstanceOf(UnlockError);
    expect(e!.code).toBe('cancelled');
    expect(e!.message).toBe('cancelled');
  });

  test('an empty PRF result is prf_unsupported', async () => {
    await setUpPasskey(fakePrf(), store);
    await lock(store, createWallet(store));
    const e = await codeOf(unlockWithPasskey(prfThrowing(new PrfUnsupportedError()), store));
    expect(e).toBeInstanceOf(UnlockError);
    expect(e!.code).toBe('prf_unsupported');
  });

  test('a corrupted passSalt or prfSalt is corrupt_config', async () => {
    await setUpPassphrase('pw pw pw', store);
    await lock(store, createWallet(store));
    const good = (await store.getConfig())!;
    for (const passSalt of ['!!!not base64!!!', 'AAAA']) {
      await store.setConfig({ ...good, passSalt });
      const e = await codeOf(unlockWithPassphrase('pw pw pw', store));
      expect(e).toBeInstanceOf(UnlockError);
      expect(e!.code).toBe('corrupt_config');
    }
    await setUpPasskey(fakePrf(), store);
    await lock(store, createWallet(store));
    await store.setConfig({ ...(await store.getConfig())!, prfSalt: '!!!not base64!!!' });
    const e = await codeOf(unlockWithPasskey(fakePrf(), store));
    expect(e).toBeInstanceOf(UnlockError);
    expect(e!.code).toBe('corrupt_config');
  });

  test('a wrong secret is still wrong_secret', async () => {
    await setUpPassphrase('right one', store);
    await lock(store, createWallet(store));
    expect((await codeOf(unlockWithPassphrase('wrong one', store)))!.code).toBe('wrong_secret');
  });
});

describe('setup is guarded at the moment of writing', () => {
  const tok = async () => ({ owner: 'acme', ownerDisplay: 'Acme', login: 'l', kind: 'fine-grained' as const, ...(await encryptToken((await store.getUnlocked())!.key, 't')) });

  test('a token stored while the passkey prompt is open fails setup unless wipeTokens is true', async () => {
    await setUpPassphrase('pw pw pw', store);
    const before = await store.getConfig();
    const slow: PrfProvider = { ...fakePrf(), register: async () => { await store.putToken(await tok()); return fakePrf().register(); } };
    // token appears after the first (empty) check... start from a store with no tokens
    await store.clearTokens();
    const e = await setUpPasskey(slow, store).then(() => null, (x: unknown) => x as UnlockError);
    expect(e).toBeInstanceOf(UnlockError);
    expect(e!.code).toBe('confirm_required');
    expect(await store.getConfig()).toEqual(before);
    expect(await store.listTokens()).toHaveLength(1);
    await store.clearTokens();
    await setUpPasskey(slow, store, { wipeTokens: true });
    expect((await store.getConfig())?.mode).toBe('passkey');
    expect(await store.listTokens()).toEqual([]);
  });
});

describe('persistClassic is kept across re-setup and mode switches', () => {
  test('carried over by setUpPassphrase, setUpPasskey and setUpSession', async () => {
    await setUpPassphrase('pw pw pw', store);
    await store.setConfig({ ...(await store.getConfig())!, persistClassic: true });
    await setUpPassphrase('pw pw pw', store);
    expect((await store.getConfig())?.persistClassic).toBe(true);
    await setUpPasskey(fakePrf(), store);
    expect((await store.getConfig())?.persistClassic).toBe(true);
    await setUpSession(store);
    expect(await store.getConfig()).toEqual({ mode: 'session', persistClassic: true });
  });

  test('stays unset when it never was set', async () => {
    await setUpPassphrase('pw pw pw', store);
    await setUpPassphrase('pw pw pw', store);
    expect((await store.getConfig())?.persistClassic).toBeUndefined();
  });
});
