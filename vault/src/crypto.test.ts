import { describe, expect, test, vi } from 'vitest';
import { setPassphraseIterationsForTests } from './crypto.testing';
import {
  createDataKey,
  decryptToken,
  encryptToken,
  unwrapDataKey,
  wrapDataKey,
  wrappingKeyFromPassphrase,
  wrappingKeyFromPrf,
} from './crypto';

const salt16 = () => crypto.getRandomValues(new Uint8Array(16));

describe('data key', () => {
  test('createDataKey is AES-GCM 256, extractable, encrypt/decrypt only', async () => {
    const k = await createDataKey();
    expect(k.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
    expect(k.extractable).toBe(true);
    expect([...k.usages].sort()).toEqual(['decrypt', 'encrypt']);
  });

  test('unwrapped key is non-extractable and decrypts what the original encrypted', async () => {
    const dk = await createDataKey();
    const w = await wrappingKeyFromPassphrase('pw', salt16());
    const wrapped = await wrapDataKey(dk, w);
    const work = await unwrapDataKey(wrapped, w);
    expect(work.extractable).toBe(false);
    const s = await encryptToken(dk, 'ghp_secret');
    expect(await decryptToken(work, s)).toBe('ghp_secret');
    await expect(crypto.subtle.exportKey('raw', work)).rejects.toThrow();
  });

  test('unwrap with the wrong wrapping key throws', async () => {
    const dk = await createDataKey();
    const w1 = await wrappingKeyFromPassphrase('one', salt16());
    const w2 = await wrappingKeyFromPassphrase('two', salt16());
    const wrapped = await wrapDataKey(dk, w1);
    await expect(unwrapDataKey(wrapped, w2)).rejects.toThrow();
  });
});

describe('tokens', () => {
  test('token encrypted under data key decrypts; wrong key fails', async () => {
    const k1 = await createDataKey();
    const k2 = await createDataKey();
    const s = await encryptToken(k1, 'github_pat_abc');
    expect(s.iv.byteLength).toBe(12);
    expect(await decryptToken(k1, s)).toBe('github_pat_abc');
    await expect(decryptToken(k2, s)).rejects.toThrow();
  });

  test('fresh IV every call', async () => {
    const k = await createDataKey();
    const a = await encryptToken(k, 't');
    const b = await encryptToken(k, 't');
    expect(a.iv).not.toEqual(b.iv);
  });

  test('aad binds the ciphertext', async () => {
    const k = await createDataKey();
    const s = await encryptToken(k, 't', 'v1|acme|fine-grained');
    expect(await decryptToken(k, s, 'v1|acme|fine-grained')).toBe('t');
    await expect(decryptToken(k, s, 'v1|other|fine-grained')).rejects.toThrow();
    await expect(decryptToken(k, s)).rejects.toThrow();
  });
});

describe('wrapping keys', () => {
  test('passphrase wrapping uses PBKDF2-SHA256 600000 iterations and 16-byte salt', async () => {
    setPassphraseIterationsForTests(null); // the real production count
    const spy = vi.spyOn(crypto.subtle, 'deriveKey');
    const salt = salt16();
    const k = await wrappingKeyFromPassphrase('correct horse', salt);
    const params = spy.mock.calls[0]![0] as Pbkdf2Params;
    expect(params.name).toBe('PBKDF2');
    expect(params.hash).toBe('SHA-256');
    expect(params.iterations).toBe(600_000);
    expect(new Uint8Array(params.salt as ArrayBuffer).byteLength).toBe(16);
    spy.mockRestore();
    setPassphraseIterationsForTests(1000);
    expect(k.algorithm).toMatchObject({ name: 'AES-KW', length: 256 });
    expect(k.extractable).toBe(false);
    expect([...k.usages].sort()).toEqual(['unwrapKey', 'wrapKey']);
  });

  test('rejects an iteration count below 600000 through the public parameter', async () => {
    setPassphraseIterationsForTests(null);
    try {
      await expect(wrappingKeyFromPassphrase('x', salt16(), 1000)).rejects.toThrow('bad_iterations');
      await expect(wrappingKeyFromPassphrase('x', salt16(), 599_999)).rejects.toThrow('bad_iterations');
    } finally {
      setPassphraseIterationsForTests(1000);
    }
  });

  test('rejects a salt that is not 16 bytes', async () => {
    await expect(wrappingKeyFromPassphrase('x', new Uint8Array(8))).rejects.toThrow();
  });

  test('prf wrapping key uses HKDF-SHA256 with the reviewmd info string', async () => {
    const spy = vi.spyOn(crypto.subtle, 'deriveKey');
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const k = await wrappingKeyFromPrf(crypto.getRandomValues(new Uint8Array(32)).buffer, salt);
    const p = spy.mock.calls[0]![0] as HkdfParams;
    spy.mockRestore();
    expect(p.name).toBe('HKDF');
    expect(p.hash).toBe('SHA-256');
    expect(new TextDecoder().decode(p.info as ArrayBuffer)).toBe('reviewmd-vault/wrap/v1');
    expect(k.algorithm).toMatchObject({ name: 'AES-KW', length: 256 });
    expect(k.extractable).toBe(false);
    expect([...k.usages].sort()).toEqual(['unwrapKey', 'wrapKey']);
  });

  test('same prf output and salt derive a key that unwraps', async () => {
    const prf = crypto.getRandomValues(new Uint8Array(32));
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const dk = await createDataKey();
    const wrapped = await wrapDataKey(dk, await wrappingKeyFromPrf(prf.buffer, salt));
    const work = await unwrapDataKey(wrapped, await wrappingKeyFromPrf(prf.slice().buffer, salt));
    expect(work.extractable).toBe(false);
    const other = crypto.getRandomValues(new Uint8Array(32));
    await expect(unwrapDataKey(wrapped, await wrappingKeyFromPrf(other.buffer, salt))).rejects.toThrow();
  });
});
