import type { Env } from './config';

export type Purpose = 'session' | 'refresh' | 'oauth';
type RingKey = { kid: string; ikm: CryptoKey };
export interface KeyRing {
  current: RingKey;
  previous: RingKey | null;
}

const MAX_COOKIE_VALUE = 4000;
const enc = new TextEncoder();
const dec = new TextDecoder();

function toB64u(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64u(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

async function importKey(b64: string | undefined): Promise<RingKey | null> {
  if (!b64) return null;
  const raw = fromB64u(b64);
  if (!raw || raw.length !== 32) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', raw));
  const kid = [...digest.slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const ikm = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  return { kid, ikm };
}

/**
 * Both keys are 32 random bytes written as unpadded base64url (43 characters). Null, so sign-in is off, when the current
 * key is missing or unusable, and also when a previous key is set but unusable: dropping it quietly would sign every
 * user out at the rotation that was meant to keep them signed in.
 */
export async function loadKeyRing(env: Env): Promise<KeyRing | null> {
  const current = await importKey(env.SESSION_KEY);
  if (!current) return null;
  if (!env.SESSION_KEY_PREVIOUS) return { current, previous: null };
  const previous = await importKey(env.SESSION_KEY_PREVIOUS);
  return previous ? { current, previous } : null;
}

function aesKey(ikm: CryptoKey, purpose: Purpose, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(`reviewmd/${purpose}/v1`) },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

const aad = (cookieName: string, purpose: Purpose, kid: string) => enc.encode(`${cookieName}|${purpose}|v1|${kid}`);

export async function seal(ring: KeyRing, purpose: Purpose, cookieName: string, payload: object): Promise<string> {
  const { kid, ikm } = ring.current;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(ikm, purpose, 'encrypt');
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad(cookieName, purpose, kid) },
      key,
      enc.encode(JSON.stringify(payload)),
    ),
  );
  const value = `v1.${kid}.${toB64u(iv)}.${toB64u(ct)}`;
  if (value.length > MAX_COOKIE_VALUE) throw new Error('sealed cookie value too large');
  return value;
}

/** Returns null on any failure: bad format, unknown key, failed authentication, or bad JSON. */
export async function unseal<T>(ring: KeyRing, purpose: Purpose, cookieName: string, value: string): Promise<T | null> {
  try {
    const parts = value.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') return null;
    const [, kid, ivPart, ctPart] = parts as [string, string, string, string];
    const k = [ring.current, ring.previous].find((c) => c && c.kid === kid);
    if (!k) return null;
    const iv = fromB64u(ivPart);
    const ct = fromB64u(ctPart);
    if (!iv || iv.length !== 12 || !ct) return null;
    const key = await aesKey(k.ikm, purpose, 'decrypt');
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad(cookieName, purpose, kid) },
      key,
      ct,
    );
    return JSON.parse(dec.decode(pt)) as T;
  } catch {
    return null;
  }
}
