import { createVaultSession, type Unlocked, type VaultSession } from './session';

export type { Unlocked };

export type VaultMode = 'passkey' | 'passphrase' | 'session';

export type VaultConfig = {
  mode: VaultMode;
  wrappedDataKey?: ArrayBuffer;
  credentialId?: string;
  prfSalt?: string;
  passSalt?: string;
  /** Default false: classic tokens stay in memory only. */
  persistClassic?: boolean;
};

export type TokenKind = 'fine-grained' | 'classic';

/** `owner` is the lowercased key; `ownerDisplay` is what the user typed. */
export type TokenRecord = {
  owner: string;
  ownerDisplay: string;
  login: string;
  kind: TokenKind;
  iv: Uint8Array;
  ct: ArrayBuffer;
};

/**
 * The vault's state as one page sees it. Config and encrypted tokens are in IndexedDB. The working key is not: it is
 * held by `session`, in this page's memory only (R261), and the three `...Unlocked` methods only pass through to it.
 */
export type VaultStore = {
  /** This page's memory: the working key and the keys that are never saved. Nothing in it is written to any storage. */
  readonly session: VaultSession;
  getConfig(): Promise<VaultConfig | null>;
  setConfig(c: VaultConfig): Promise<void>;
  /** Memory only. Null when locked, when the window ran out, or when no open vault page had the key to share. */
  getUnlocked(): Promise<Unlocked | null>;
  /** Memory only: kept by this page and given to the other open vault pages. */
  setUnlocked(key: CryptoKey, until: number): Promise<void>;
  /** Lock: drops the working key and every memory-only key, here and in every other open vault page. */
  clearUnlocked(): Promise<void>;
  putToken(t: TokenRecord): Promise<void>;
  listTokens(): Promise<TokenRecord[]>;
  deleteToken(owner: string): Promise<void>;
  clearTokens(): Promise<void>;
  /**
   * Setup and mode switches: config and (when asked) the token clear in ONE transaction. Refuses with
   * Error('tokens_present') when tokens exist and wipeTokens is false. Only once that is written does memory follow:
   * every vault page is locked (the old working key opens nothing any more), then `unlocked`, if given, is shared.
   */
  commitSetup(s: { config: VaultConfig; unlocked: { key: CryptoKey; until: number } | null; wipeTokens: boolean }): Promise<void>;
  /** Locks every vault page, then deletes the whole database. Rejects with WipeBlockedError if another tab keeps it open. */
  wipe(): Promise<void>;
};

/** Deletion stayed blocked: tell the user to close other Review-MD tabs. */
export class WipeBlockedError extends Error {
  constructor() {
    super('wipe_blocked');
    this.name = 'WipeBlockedError';
  }
}

const WIPE_BLOCKED_MS = 10_000;

const DB_NAME = 'reviewmd-vault';
// Version 1 had a third store, `unlocked`, holding the working key on disk (F-4). Version 2 deletes it.
const DB_VERSION = 2;
const SINGLE = 'current';

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new Error('storage_failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(new Error('storage_failed'));
    tx.onabort = () => reject(new Error('storage_failed'));
  });
}

export function createVaultStore(opts?: { wipeTimeoutMs?: number; session?: VaultSession }): VaultStore {
  const wipeTimeoutMs = opts?.wipeTimeoutMs ?? WIPE_BLOCKED_MS;
  const session = opts?.session ?? createVaultSession();
  let dbPromise: Promise<IDBDatabase> | null = null;

  const open = (): Promise<IDBDatabase> => {
    dbPromise ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('config')) db.createObjectStore('config');
        if (!db.objectStoreNames.contains('tokens')) db.createObjectStore('tokens', { keyPath: 'owner' });
        // First run after F-4: a working key saved by the old version is deleted, along with the place it was kept.
        if (db.objectStoreNames.contains('unlocked')) db.deleteObjectStore('unlocked');
      };
      req.onsuccess = () => {
        // another tab or wipe() asked us to let go
        req.result.onversionchange = () => {
          req.result.close();
          dbPromise = null;
        };
        resolve(req.result);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(new Error('storage_failed'));
      };
    });
    return dbPromise;
  };

  const run = async <T>(
    storeName: 'config' | 'tokens',
    mode: IDBTransactionMode,
    fn: (s: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> => {
    const db = await open();
    const tx = db.transaction(storeName, mode);
    const [result] = await Promise.all([done(fn(tx.objectStore(storeName))), txDone(tx)]);
    return result;
  };

  return {
    session,
    async getConfig() {
      return ((await run('config', 'readonly', (s) => s.get(SINGLE))) as VaultConfig | undefined) ?? null;
    },
    async setConfig(c) {
      await run('config', 'readwrite', (s) => s.put(c, SINGLE));
    },
    async getUnlocked() {
      await session.whenReady();
      return session.getUnlocked();
    },
    async setUnlocked(key, until) {
      session.setUnlocked(key, until);
    },
    async clearUnlocked() {
      session.lock();
    },
    async putToken(t) {
      await run('tokens', 'readwrite', (s) => s.put(t));
    },
    async listTokens() {
      return (await run('tokens', 'readonly', (s) => s.getAll())) as TokenRecord[];
    },
    async deleteToken(owner) {
      await run('tokens', 'readwrite', (s) => s.delete(owner));
    },
    async clearTokens() {
      await run('tokens', 'readwrite', (s) => s.clear());
    },
    async commitSetup({ config, unlocked, wipeTokens }) {
      if (unlocked?.key.extractable) throw new Error('bad_key');
      const db = await open();
      const tx = db.transaction(['config', 'tokens'], 'readwrite');
      const finished = txDone(tx);
      let refused = false;
      try {
        const countReq = tx.objectStore('tokens').count();
        countReq.onsuccess = () => {
          try {
            if (countReq.result > 0 && !wipeTokens) {
              refused = true;
              tx.abort();
              return;
            }
            if (wipeTokens) tx.objectStore('tokens').clear();
            tx.objectStore('config').put(config, SINGLE);
          } catch {
            tx.abort();
          }
        };
      } catch {
        tx.abort();
      }
      try {
        await finished;
      } catch {
        if (refused) throw new Error('tokens_present');
        throw new Error('storage_failed');
      }
      session.lock();
      if (unlocked) session.setUnlocked(unlocked.key, unlocked.until);
    },
    async wipe() {
      session.lock(); // first, so every page lets go even when the deletion is blocked
      if (dbPromise) {
        const db = await dbPromise.catch(() => null);
        db?.close();
        dbPromise = null;
      }
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const req = indexedDB.deleteDatabase(DB_NAME);
        req.onsuccess = () => {
          clearTimeout(timer);
          resolve();
        };
        req.onerror = () => {
          clearTimeout(timer);
          reject(new Error('storage_failed'));
        };
        // Another connection has not let go yet. Keep waiting for success, but not forever.
        req.onblocked = () => {
          timer ??= setTimeout(() => reject(new WipeBlockedError()), wipeTimeoutMs);
        };
      });
    },
  };
}
