// Vault crypto: WebCrypto only. Nothing here logs, or puts a token, passphrase,
// PRF output or key material into an error message.

export type Sealed = { iv: Uint8Array; ct: ArrayBuffer };

const enc = new TextEncoder();
const dec = new TextDecoder();
const WRAP_INFO = 'reviewmd-vault/wrap/v1';
const PBKDF2_ITERATIONS = 600_000;
const PASS_SALT_BYTES = 16;

/** Mutable only through crypto.testing.ts, which no production file imports. */
export const passphraseTuning = { iterations: PBKDF2_ITERATIONS, min: PBKDF2_ITERATIONS };

export function b64urlEncode(bytes: Uint8Array | ArrayBuffer): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(text: string): Uint8Array {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

/** AES-GCM-256, extractable ONLY so it can be wrapped once at setup. Never store or post it. */
export function createDataKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

export function wrapDataKey(dataKey: CryptoKey, wrapping: CryptoKey): Promise<ArrayBuffer> {
  return crypto.subtle.wrapKey('raw', dataKey, wrapping, 'AES-KW');
}

/** The returned working key is non-extractable. Throws when the wrapping key is wrong. */
export function unwrapDataKey(wrapped: ArrayBuffer, wrapping: CryptoKey): Promise<CryptoKey> {
  return crypto.subtle.unwrapKey('raw', wrapped, wrapping, 'AES-KW', { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
}

export async function wrappingKeyFromPrf(prfOutput: ArrayBuffer, salt: Uint8Array): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey('raw', prfOutput, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: enc.encode(WRAP_INFO) },
    ikm,
    { name: 'AES-KW', length: 256 },
    false,
    ['wrapKey', 'unwrapKey'],
  );
}

export async function wrappingKeyFromPassphrase(
  passphrase: string,
  salt: Uint8Array,
  iterations: number = passphraseTuning.iterations,
): Promise<CryptoKey> {
  if (salt.byteLength !== PASS_SALT_BYTES) throw new Error('bad_salt');
  if (!(iterations >= passphraseTuning.min)) throw new Error('bad_iterations');
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    base,
    { name: 'AES-KW', length: 256 },
    false,
    ['wrapKey', 'unwrapKey'],
  );
}

function gcmParams(iv: Uint8Array, aad?: string): AesGcmParams {
  const p: AesGcmParams = { name: 'AES-GCM', iv: iv as BufferSource };
  if (aad !== undefined) p.additionalData = enc.encode(aad);
  return p;
}

export async function encryptToken(dataKey: CryptoKey, token: string, aad?: string): Promise<Sealed> {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt(gcmParams(iv, aad), dataKey, enc.encode(token));
  return { iv, ct };
}

export async function decryptToken(dataKey: CryptoKey, s: Sealed, aad?: string): Promise<string> {
  return dec.decode(await crypto.subtle.decrypt(gcmParams(s.iv, aad), dataKey, s.ct));
}

export const PASSPHRASE_SALT_BYTES = PASS_SALT_BYTES;
