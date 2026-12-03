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
  /** Deletes the whole database. */
  wipe(): Promise<void>;
};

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

export function createVaultStore(): VaultStore {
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
    const result = done(fn(tx.objectStore(storeName)));
    await txDone(tx);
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
    async wipe() {
      if (dbPromise) {
        const db = await dbPromise.catch(() => null);
        db?.close();
        dbPromise = null;
      }
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.deleteDatabase(DB_NAME);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(new Error('storage_failed'));
        req.onblocked = () => resolve();
      });
    },
  };
}
