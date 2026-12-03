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
import { PrfUnsupportedError, type PrfProvider } from './prf';
import type { VaultConfig, VaultStore } from './store';
import type { Wallet } from './wallet';

/** "Stays unlocked" window. Fixed from the moment of unlock, not sliding. */
export const UNLOCK_WINDOW_MS = 8 * 60 * 60 * 1000;

export type UnlockErrorCode =
  | 'wrong_secret'
  | 'not_set_up'
  | 'wrong_mode'
  | 'confirm_required'
  | 'cancelled'
  | 'prf_unsupported'
  | 'corrupt_config';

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

/** Writes config, unlocked key and the token clear in ONE transaction; re-checks the token guard there. */
async function commit(
  store: VaultStore,
  config: VaultConfig,
  unlocked: { key: CryptoKey; until: number } | null,
  opts?: SetUpOptions,
): Promise<void> {
  try {
    await store.commitSetup({ config, unlocked, wipeTokens: opts?.wipeTokens === true });
  } catch (e) {
    if (e instanceof Error && e.message === 'tokens_present') throw new UnlockError('confirm_required');
    throw e;
  }
}

/** The opt-in to keep classic tokens on disk survives re-setup and mode switches. */
async function carriedOver(store: VaultStore): Promise<Pick<VaultConfig, 'persistClassic'>> {
  return (await store.getConfig())?.persistClassic === true ? { persistClassic: true } : {};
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
  await commit(store, { ...config, ...(await carriedOver(store)), wrappedDataKey }, { key: working, until: Date.now() + UNLOCK_WINDOW_MS }, opts);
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
  await commit(store, { mode: 'session', ...(await carriedOver(store)) }, null, opts);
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

/** Cancelled prompt, missing PRF support: typed, generic, no detail from the underlying error. */
function prfFailure(e: unknown): UnlockError | unknown {
  if (e instanceof PrfUnsupportedError) return new UnlockError('prf_unsupported');
  const name = typeof e === 'object' && e !== null ? (e as { name?: unknown }).name : undefined;
  if (name === 'NotAllowedError' || name === 'AbortError') return new UnlockError('cancelled');
  return e;
}

export async function unlockWithPasskey(prf: PrfProvider, store: VaultStore): Promise<void> {
  const cfg = await store.getConfig();
  if (!cfg) throw new UnlockError('not_set_up');
  if (cfg.mode !== 'passkey' || !cfg.credentialId || !cfg.prfSalt || !cfg.wrappedDataKey) {
    throw new UnlockError('wrong_mode');
  }
  let salt: Uint8Array;
  try {
    salt = b64urlDecode(cfg.prfSalt);
  } catch {
    throw new UnlockError('corrupt_config');
  }
  let out: ArrayBuffer;
  try {
    out = await prf.evaluate(cfg.credentialId, cfg.prfSalt);
  } catch (e) {
    throw prfFailure(e);
  }
  const wrapping = await wrappingKeyFromPrf(out, salt);
  await unwrapOrFail(store, cfg.wrappedDataKey, wrapping);
}

export async function unlockWithPassphrase(passphrase: string, store: VaultStore): Promise<void> {
  const cfg = await store.getConfig();
  if (!cfg) throw new UnlockError('not_set_up');
  if (cfg.mode !== 'passphrase' || !cfg.passSalt || !cfg.wrappedDataKey) throw new UnlockError('wrong_mode');
  let wrapping: CryptoKey;
  try {
    wrapping = await wrappingKeyFromPassphrase(passphrase, b64urlDecode(cfg.passSalt));
  } catch {
    throw new UnlockError('corrupt_config'); // bad base64 or a salt that is not 16 bytes
  }
  await unwrapOrFail(store, cfg.wrappedDataKey, wrapping);
}

/**
 * Lock: forget the working key and every memory-only token. The wallet is required: a lock that leaves memory tokens usable is not a lock.
 * Config and persisted (encrypted) tokens stay.
 */
export async function lock(store: VaultStore, wallet: Pick<Wallet, 'forgetMemoryTokens'>): Promise<void> {
  wallet.forgetMemoryTokens();
  await store.clearUnlocked();
}
