import { describe, expect, test } from 'vitest';
import type { Env } from './config';
import { loadKeyRing, seal, unseal } from './seal';
import { COOKIE_REFRESH, COOKIE_SESSION } from './cookies';

const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const key = (fill: number) => b64u(new Uint8Array(32).fill(fill));
const envWith = (o: Partial<Env>) => o as Env;

describe('loadKeyRing', () => {
  test('null when SESSION_KEY is missing, malformed, or the wrong length', async () => {
    expect(await loadKeyRing(envWith({}))).toBeNull();
    expect(await loadKeyRing(envWith({ SESSION_KEY: '!!!not base64url!!!' }))).toBeNull();
    expect(await loadKeyRing(envWith({ SESSION_KEY: b64u(new Uint8Array(16)) }))).toBeNull();
    expect(await loadKeyRing(envWith({ SESSION_KEY: b64u(new Uint8Array(33)) }))).toBeNull();
  });

  test('derives an 8-hex kid; no previous key, or an empty one, is fine', async () => {
    for (const previous of [undefined, '']) {
      const ring = await loadKeyRing(envWith({ SESSION_KEY: key(1), SESSION_KEY_PREVIOUS: previous }));
      expect(ring!.current.kid).toMatch(/^[0-9a-f]{8}$/);
      expect(ring!.previous).toBeNull();
    }
  });

  test('a previous key that is set but unusable is a configuration error, not silently dropped (F-31)', async () => {
    const padded = Buffer.from(new Uint8Array(32).fill(1)).toString('base64'); // what `openssl rand -base64 32` gives
    for (const previous of ['garbage', padded, b64u(new Uint8Array(16))]) {
      expect(await loadKeyRing(envWith({ SESSION_KEY: key(1), SESSION_KEY_PREVIOUS: previous })), previous).toBeNull();
    }
  });

  test('the current key must be unpadded base64url: padded standard base64 is refused (F-31)', async () => {
    expect(await loadKeyRing(envWith({ SESSION_KEY: Buffer.from(new Uint8Array(32).fill(1)).toString('base64') }))).toBeNull();
  });
});

describe('seal/unseal', () => {
  test('seal/unseal round-trips', async () => {
    const ring = (await loadKeyRing(envWith({ SESSION_KEY: key(1) })))!;
    const payload = { at: 'tok', uid: 7 };
    const v = await seal(ring, 'session', COOKIE_SESSION, payload);
    expect(v).toMatch(/^v1\.[0-9a-f]{8}\.[\w-]+\.[\w-]+$/);
    expect(await unseal(ring, 'session', COOKIE_SESSION, v)).toEqual(payload);
  });

  test('uses a fresh IV each time', async () => {
    const ring = (await loadKeyRing(envWith({ SESSION_KEY: key(1) })))!;
    const a = await seal(ring, 'session', COOKIE_SESSION, { a: 1 });
    const b = await seal(ring, 'session', COOKIE_SESSION, { a: 1 });
    expect(a).not.toBe(b);
  });

  test('value sealed for __Host-rmd_r does not unseal as __Host-rmd_s (AAD binds name+purpose)', async () => {
    const ring = (await loadKeyRing(envWith({ SESSION_KEY: key(1) })))!;
    const v = await seal(ring, 'refresh', COOKIE_REFRESH, { rt: 'x' });
    expect(await unseal(ring, 'session', COOKIE_SESSION, v)).toBeNull();
    expect(await unseal(ring, 'refresh', COOKIE_SESSION, v)).toBeNull();
    expect(await unseal(ring, 'session', COOKIE_REFRESH, v)).toBeNull();
  });

  test('previous key still unseals; unknown kid returns null', async () => {
    const oldRing = (await loadKeyRing(envWith({ SESSION_KEY: key(1) })))!;
    const v = await seal(oldRing, 'session', COOKIE_SESSION, { n: 1 });
    const rotated = (await loadKeyRing(envWith({ SESSION_KEY: key(2), SESSION_KEY_PREVIOUS: key(1) })))!;
    expect(await unseal(rotated, 'session', COOKIE_SESSION, v)).toEqual({ n: 1 });
    const unrelated = (await loadKeyRing(envWith({ SESSION_KEY: key(3) })))!;
    expect(await unseal(unrelated, 'session', COOKIE_SESSION, v)).toBeNull();
  });

  test('never throws on garbage, tampering, or bad JSON', async () => {
    const ring = (await loadKeyRing(envWith({ SESSION_KEY: key(1) })))!;
    const v = await seal(ring, 'session', COOKIE_SESSION, { n: 1 });
    const parts = v.split('.');
    const tampered = [parts[0], parts[1], parts[2], parts[3]!.slice(0, -2) + 'AA'].join('.');
    for (const bad of ['', 'x', 'v1.a.b', 'v2.' + parts.slice(1).join('.'), tampered, v + '.extra', 'v1.zzzzzzzz.@@.@@']) {
      expect(await unseal(ring, 'session', COOKIE_SESSION, bad)).toBeNull();
    }
  });

  test('throws when the sealed value would exceed 4000 characters', async () => {
    const ring = (await loadKeyRing(envWith({ SESSION_KEY: key(1) })))!;
    await expect(seal(ring, 'session', COOKIE_SESSION, { big: 'x'.repeat(4000) })).rejects.toThrow();
  });
});
