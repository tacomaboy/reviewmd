import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createVaultStore, type VaultStore } from './store';
import { createWallet } from './wallet';
import { setUpPassphrase, setUpSession, lock, unlockWithPassphrase, UNLOCK_WINDOW_MS } from './unlock';
import { vi } from 'vitest';

let store: VaultStore;
beforeEach(() => { store = createVaultStore(); });
afterEach(async () => { await store.wipe(); });

const fg = (token: string) => ({ token, kind: 'fine-grained' as const, login: 'me' });
const classic = (token: string) => ({ token, kind: 'classic' as const, login: 'me' });

describe('wallet', () => {
  test('wallet picks token by owner (case-insensitive); classic token not persisted by default', async () => {
    await setUpPassphrase('pw pw pw', store);
    const w = createWallet(store);
    await w.put('Acme', fg('tok-acme'));
    await w.put('other', classic('tok-classic'));
    expect(await w.tokenFor('acme')).toBe('tok-acme');
    expect(await w.tokenFor('ACME')).toBe('tok-acme');
    expect(await w.tokenFor('other')).toBe('tok-classic');
    expect(await w.tokenFor('nobody')).toBeNull();
    const stored = await store.listTokens();
    expect(stored.map((t) => t.owner)).toEqual(['acme']);
    const list = await w.listOwners();
    expect(list).toEqual(
      expect.arrayContaining([
        { owner: 'Acme', login: 'me', kind: 'fine-grained', persisted: true },
        { owner: 'other', login: 'me', kind: 'classic', persisted: false },
      ]),
    );
    expect(list).toHaveLength(2);
  });

  test('classic tokens persist when persistClassic is set', async () => {
    await setUpPassphrase('pw pw pw', store);
    await store.setConfig({ ...(await store.getConfig())!, persistClassic: true });
    const w = createWallet(store);
    await w.put('o', classic('c'));
    expect((await store.listTokens()).map((t) => t.owner)).toEqual(['o']);
    expect((await w.listOwners())[0]!.persisted).toBe(true);
  });

  test('stored ciphertext does not contain the token and is bound to owner and kind', async () => {
    await setUpPassphrase('pw pw pw', store);
    const w = createWallet(store);
    await w.put('acme', fg('supersecret'));
    const rec = (await store.listTokens())[0]!;
    expect(new TextDecoder().decode(rec.ct)).not.toContain('supersecret');
    // moved to another owner or kind: fails to decrypt, so tokenFor yields null
    await store.putToken({ ...rec, owner: 'evil', ownerDisplay: 'evil' });
    await store.putToken({ ...rec, owner: 'acme2', ownerDisplay: 'acme2', kind: 'classic' });
    expect(await w.tokenFor('evil')).toBeNull();
    expect(await w.tokenFor('acme2')).toBeNull();
    expect(await w.tokenFor('acme')).toBe('supersecret');
  });

  test('R289: with a saved key and a memory copy for one owner, the account listed is the one whose key is used', async () => {
    await setUpPassphrase('pw pw pw', store);
    const w = createWallet(store);
    await w.put('acme', { token: 'tok-alice', kind: 'fine-grained', login: 'alice' });
    // Two Keys pages saving at once can leave both (one's save, the other's memory copy, received late).
    store.session.putMem({ owner: 'acme', login: 'bob', kind: 'classic', token: 'tok-bob', until: (await store.getUnlocked())!.until });
    expect(await w.keyFor('acme')).toEqual({ token: 'tok-bob', login: 'bob' });
    expect(await w.listOwners()).toEqual([{ owner: 'acme', login: 'bob', kind: 'classic', persisted: false }]);
    store.session.removeMem('acme');
    expect(await w.keyFor('acme')).toEqual({ token: 'tok-alice', login: 'alice' });
    expect(await w.listOwners()).toEqual([{ owner: 'acme', login: 'alice', kind: 'fine-grained', persisted: true }]);
  });

  test('persisted token while locked: null, no throw; is readable again after unlock', async () => {
    await setUpPassphrase('pw pw pw', store);
    const w = createWallet(store);
    await w.put('acme', fg('t'));
    lock(store);
    expect(await w.tokenFor('acme')).toBeNull();
    expect((await w.listOwners())).toHaveLength(1);
    await unlockWithPassphrase('pw pw pw', store);
    expect(await w.tokenFor('acme')).toBe('t');
  });

  test('a lock while a saved key is being decrypted: the key read for the ended window is not handed out', async () => {
    await setUpPassphrase('pw pw pw', store);
    const w = createWallet(store);
    await w.put('acme', fg('t'));
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce(async (...args: Parameters<SubtleCrypto['decrypt']>) => {
      const plain = await decrypt(...args);
      lock(store); // lands while the decrypt is still pending
      return plain;
    });
    try {
      expect(await w.tokenFor('acme')).toBeNull();
    } finally {
      spy.mockRestore();
    }
    await unlockWithPassphrase('pw pw pw', store);
    expect(await w.tokenFor('acme')).toBe('t');
  });

  test('put of a persisted token while locked throws a generic error without the token', async () => {
    await setUpPassphrase('pw pw pw', store);
    lock(store);
    const w = createWallet(store);
    const err = await w.put('acme', fg('SECRET-TOKEN')).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).not.toContain('SECRET-TOKEN');
  });

  test('session mode never writes tokens to IndexedDB', async () => {
    await setUpSession(store);
    const w = createWallet(store);
    await w.put('acme', fg('a'));
    await w.put('b', classic('b'));
    expect(await store.listTokens()).toEqual([]);
    expect(await w.tokenFor('acme')).toBe('a');
    expect((await w.listOwners()).every((o) => !o.persisted)).toBe(true);
  });

  test('no config at all behaves like memory-only', async () => {
    const w = createWallet(store);
    await w.put('acme', fg('a'));
    expect(await store.listTokens()).toEqual([]);
    expect(await w.tokenFor('acme')).toBe('a');
  });

  test('put replaces across persistence; remove deletes both', async () => {
    await setUpPassphrase('pw pw pw', store);
    const w = createWallet(store);
    await w.put('acme', classic('mem'));
    await w.put('acme', fg('disk'));
    expect(await w.tokenFor('acme')).toBe('disk');
    expect(await w.listOwners()).toHaveLength(1);
    await w.put('acme', classic('mem2'));
    expect(await store.listTokens()).toEqual([]);
    expect(await w.tokenFor('acme')).toBe('mem2');
    await w.put('x', fg('d'));
    await w.remove('X');
    await w.remove('acme');
    expect(await w.listOwners()).toEqual([]);
    expect(await store.listTokens()).toEqual([]);
  });

  test('wallet wipe clears memory and deletes the whole database', async () => {
    await setUpPassphrase('pw pw pw', store);
    const w = createWallet(store);
    await w.put('a', fg('1'));
    await w.put('b', classic('2'));
    await w.wipe();
    expect(await w.listOwners()).toEqual([]);
    expect(await store.listTokens()).toEqual([]);
    expect(await store.getConfig()).toBeNull();
    expect(await store.getUnlocked()).toBeNull();
  });

  test('store wipe + wallet wipe leaves nothing', async () => {
    await setUpPassphrase('pw pw pw', store);
    const w = createWallet(store);
    await w.put('a', classic('2'));
    await w.wipe();
    await store.wipe();
    expect(await store.getConfig()).toBeNull();
    expect(await w.tokenFor('a')).toBeNull();
  });

  test('lock clears memory-only tokens in session mode', async () => {
    await setUpSession(store);
    const w = createWallet(store);
    await w.put('acme', fg('a'));
    lock(store);
    expect(await w.tokenFor('acme')).toBeNull();
    expect(await w.listOwners()).toEqual([]);
  });

  test('lock clears memory-only classic tokens in passphrase mode and they stay gone after unlock', async () => {
    await setUpPassphrase('pw pw pw', store);
    const w = createWallet(store);
    await w.put('other', classic('c'));
    expect(await w.tokenFor('other')).toBe('c');
    lock(store);
    expect(await w.tokenFor('other')).toBeNull();
    await unlockWithPassphrase('pw pw pw', store);
    expect(await w.tokenFor('other')).toBeNull();
  });

  test('a memory-only classic token in passphrase mode stops working after the unlock window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(5_000_000);
      await setUpPassphrase('pw pw pw', store);
      const w = createWallet(store);
      await w.put('other', classic('c'));
      vi.setSystemTime(5_000_000 + UNLOCK_WINDOW_MS - 1);
      expect(await w.tokenFor('other')).toBe('c');
      vi.setSystemTime(5_000_000 + UNLOCK_WINDOW_MS);
      expect(await w.tokenFor('other')).toBeNull();
      // the entry was dropped, not just hidden: a fresh unlock does not bring it back
      await unlockWithPassphrase('pw pw pw', store);
      expect(await w.tokenFor('other')).toBeNull();
      expect(await w.listOwners()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
