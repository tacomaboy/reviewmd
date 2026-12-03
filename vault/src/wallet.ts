import { decryptToken, encryptToken } from './crypto';
import type { TokenKind, VaultStore } from './store';

export type OwnerKey = { owner: string; login: string; kind: TokenKind; persisted: boolean };

export type Wallet = {
  listOwners(): Promise<OwnerKey[]>;
  put(owner: string, k: { token: string; kind: TokenKind; login: string }): Promise<void>;
  tokenFor(owner: string): Promise<string | null>;
  remove(owner: string): Promise<void>;
  wipe(): Promise<void>;
};

/** Generic on purpose; never carries a token. */
export class WalletError extends Error {
  constructor(readonly code: 'locked') {
    super(code);
    this.name = 'WalletError';
  }
}

type MemEntry = { ownerDisplay: string; login: string; kind: TokenKind; token: string };

const norm = (owner: string) => owner.toLowerCase();
/** Binds a ciphertext to its owner and kind: moving the record elsewhere breaks decryption. */
const aadFor = (owner: string, kind: TokenKind) => `v1|${norm(owner)}|${kind}`;

/**
 * Tokens that are not persisted (session mode, no setup yet, classic without
 * `persistClassic`) live only in this module's Map. Getting them to the gateway
 * frame is the caller's job.
 */
export function createWallet(store: VaultStore): Wallet {
  const mem = new Map<string, MemEntry>();

  return {
    async listOwners() {
      const out = new Map<string, OwnerKey>();
      for (const [owner, m] of mem) out.set(owner, { owner: m.ownerDisplay, login: m.login, kind: m.kind, persisted: false });
      for (const t of await store.listTokens()) {
        out.set(t.owner, { owner: t.ownerDisplay, login: t.login, kind: t.kind, persisted: true });
      }
      return [...out.values()];
    },

    async put(owner, k) {
      const key = norm(owner);
      const cfg = await store.getConfig();
      const persist = !!cfg && cfg.mode !== 'session' && (k.kind === 'fine-grained' || cfg.persistClassic === true);
      if (persist) {
        const unlocked = await store.getUnlocked();
        if (!unlocked) throw new WalletError('locked');
        const sealed = await encryptToken(unlocked.key, k.token, aadFor(owner, k.kind));
        await store.putToken({ owner: key, ownerDisplay: owner, login: k.login, kind: k.kind, ...sealed });
        mem.delete(key);
      } else {
        mem.set(key, { ownerDisplay: owner, login: k.login, kind: k.kind, token: k.token });
        await store.deleteToken(key);
      }
    },

    async tokenFor(owner) {
      const key = norm(owner);
      const m = mem.get(key);
      if (m) return m.token;
      const rec = (await store.listTokens()).find((t) => t.owner === key);
      if (!rec) return null;
      const unlocked = await store.getUnlocked();
      if (!unlocked) return null;
      try {
        return await decryptToken(unlocked.key, rec, aadFor(rec.owner, rec.kind));
      } catch {
        return null;
      }
    },

    async remove(owner) {
      const key = norm(owner);
      mem.delete(key);
      await store.deleteToken(key);
    },

    async wipe() {
      mem.clear();
      await store.wipe();
    },
  };
}
