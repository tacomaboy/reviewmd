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

export type Unlocked = { key: CryptoKey; until: number };

export type VaultStore = {
  getConfig(): Promise<VaultConfig | null>;
  setConfig(c: VaultConfig): Promise<void>;
  getUnlocked(): Promise<Unlocked | null>;
  setUnlocked(key: CryptoKey, until: number): Promise<void>;
  clearUnlocked(): Promise<void>;
  putToken(t: TokenRecord): Promise<void>;
  listTokens(): Promise<TokenRecord[]>;
  deleteToken(owner: string): Promise<void>;
  clearTokens(): Promise<void>;
  /**
   * Setup and mode switches: config, unlocked key and (when asked) the token clear in ONE
   * transaction. Refuses with Error('tokens_present') when tokens exist and wipeTokens is false.
   * `unlocked: null` clears the unlocked record (session mode).
   */
  commitSetup(s: { config: VaultConfig; unlocked: { key: CryptoKey; until: number } | null; wipeTokens: boolean }): Promise<void>;
  /** Deletes the whole database. Rejects with WipeBlockedError if another tab keeps it open. */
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
const DB_VERSION = 1;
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

export function createVaultStore(opts?: { wipeTimeoutMs?: number }): VaultStore {
  const wipeTimeoutMs = opts?.wipeTimeoutMs ?? WIPE_BLOCKED_MS;
  let dbPromise: Promise<IDBDatabase> | null = null;

  const open = (): Promise<IDBDatabase> => {
    dbPromise ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('config');
        db.createObjectStore('unlocked');
        db.createObjectStore('tokens', { keyPath: 'owner' });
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
    storeName: 'config' | 'unlocked' | 'tokens',
    mode: IDBTransactionMode,
    fn: (s: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> => {
    const db = await open();
    const tx = db.transaction(storeName, mode);
    const [result] = await Promise.all([done(fn(tx.objectStore(storeName))), txDone(tx)]);
    return result;
  };

  return {
    async getConfig() {
      return ((await run('config', 'readonly', (s) => s.get(SINGLE))) as VaultConfig | undefined) ?? null;
    },
    async setConfig(c) {
      await run('config', 'readwrite', (s) => s.put(c, SINGLE));
    },
    async getUnlocked() {
      const rec = (await run('unlocked', 'readonly', (s) => s.get(SINGLE))) as Unlocked | undefined;
      if (!rec) return null;
      if (Date.now() >= rec.until) {
        await run('unlocked', 'readwrite', (s) => s.delete(SINGLE));
        return null;
      }
      return rec;
    },
    async setUnlocked(key, until) {
      if (key.extractable) throw new Error('bad_key');
      await run('unlocked', 'readwrite', (s) => s.put({ key, until }, SINGLE));
    },
    async clearUnlocked() {
      await run('unlocked', 'readwrite', (s) => s.delete(SINGLE));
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
      const tx = db.transaction(['config', 'unlocked', 'tokens'], 'readwrite');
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
            if (unlocked) tx.objectStore('unlocked').put({ key: unlocked.key, until: unlocked.until }, SINGLE);
            else tx.objectStore('unlocked').delete(SINGLE);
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
    },
    async wipe() {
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
