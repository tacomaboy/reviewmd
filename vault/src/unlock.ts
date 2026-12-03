import {
  b64urlDecode,
  b64urlEncode,
  createDataKey,
  PASSPHRASE_SALT_BYTES,
  randomBytes,
  unwrapDataKey,
  wrapDataKey,
  wrappingKeyFromPassphrase,
  wrappingKeyFromPrf,
} from './crypto';
import type { PrfProvider } from './prf';
import type { VaultConfig, VaultStore } from './store';

/** "Stays unlocked" window. Fixed from the moment of unlock, not sliding. */
export const UNLOCK_WINDOW_MS = 8 * 60 * 60 * 1000;

export type UnlockErrorCode = 'wrong_secret' | 'not_set_up' | 'wrong_mode' | 'confirm_required';

/** Generic on purpose: never carries a passphrase, PRF output or key material. */
export class UnlockError extends Error {
  constructor(readonly code: UnlockErrorCode) {
    super(code);
    this.name = 'UnlockError';
  }
}

export type SetUpOptions = {
  /** Required (true) when tokens are already stored: a new data key makes them unreadable. */
  wipeTokens?: boolean;
};

async function guardExistingTokens(store: VaultStore, opts?: SetUpOptions): Promise<void> {
  if ((await store.listTokens()).length === 0) return;
  if (opts?.wipeTokens !== true) throw new UnlockError('confirm_required');
}

/** Wrap a fresh data key, then save config + unlocked key. Nothing is written unless every step worked. */
async function finishSetUp(
  store: VaultStore,
  wrapping: CryptoKey,
  config: Omit<VaultConfig, 'wrappedDataKey'>,
  opts?: SetUpOptions,
): Promise<void> {
  const dataKey = await createDataKey();
  const wrappedDataKey = await wrapDataKey(dataKey, wrapping);
  const working = await unwrapDataKey(wrappedDataKey, wrapping);
  if (opts?.wipeTokens === true) await store.clearTokens();
  await store.setConfig({ ...config, wrappedDataKey });
  await store.setUnlocked(working, Date.now() + UNLOCK_WINDOW_MS);
}

export async function setUpPasskey(prf: PrfProvider, store: VaultStore, opts?: SetUpOptions): Promise<void> {
  await guardExistingTokens(store, opts);
  const { credentialId, prfSalt } = await prf.register();
  const out = await prf.evaluate(credentialId, prfSalt);
  const wrapping = await wrappingKeyFromPrf(out, b64urlDecode(prfSalt));
  await finishSetUp(store, wrapping, { mode: 'passkey', credentialId, prfSalt }, opts);
}

export async function setUpPassphrase(passphrase: string, store: VaultStore, opts?: SetUpOptions): Promise<void> {
  await guardExistingTokens(store, opts);
  const salt = randomBytes(PASSPHRASE_SALT_BYTES);
  const wrapping = await wrappingKeyFromPassphrase(passphrase, salt);
  await finishSetUp(store, wrapping, { mode: 'passphrase', passSalt: b64urlEncode(salt) }, opts);
}

/** Session mode: no data key, nothing persisted but the mode itself. */
export async function setUpSession(store: VaultStore, opts?: SetUpOptions): Promise<void> {
  await guardExistingTokens(store, opts);
  if (opts?.wipeTokens === true) await store.clearTokens();
  await store.setConfig({ mode: 'session' });
  await store.clearUnlocked();
}

async function unwrapOrFail(store: VaultStore, wrapped: ArrayBuffer, wrapping: CryptoKey): Promise<void> {
  let working: CryptoKey;
  try {
    working = await unwrapDataKey(wrapped, wrapping);
  } catch {
    throw new UnlockError('wrong_secret');
  }
  await store.setUnlocked(working, Date.now() + UNLOCK_WINDOW_MS);
}

export async function unlockWithPasskey(prf: PrfProvider, store: VaultStore): Promise<void> {
  const cfg = await store.getConfig();
  if (!cfg) throw new UnlockError('not_set_up');
  if (cfg.mode !== 'passkey' || !cfg.credentialId || !cfg.prfSalt || !cfg.wrappedDataKey) {
    throw new UnlockError('wrong_mode');
  }
  const out = await prf.evaluate(cfg.credentialId, cfg.prfSalt);
  const wrapping = await wrappingKeyFromPrf(out, b64urlDecode(cfg.prfSalt));
  await unwrapOrFail(store, cfg.wrappedDataKey, wrapping);
}

export async function unlockWithPassphrase(passphrase: string, store: VaultStore): Promise<void> {
  const cfg = await store.getConfig();
  if (!cfg) throw new UnlockError('not_set_up');
  if (cfg.mode !== 'passphrase' || !cfg.passSalt || !cfg.wrappedDataKey) throw new UnlockError('wrong_mode');
  const wrapping = await wrappingKeyFromPassphrase(passphrase, b64urlDecode(cfg.passSalt));
  await unwrapOrFail(store, cfg.wrappedDataKey, wrapping);
}

/** Lock: forget the working key. Config and stored tokens stay. */
export function lock(store: VaultStore): Promise<void> {
  return store.clearUnlocked();
}
