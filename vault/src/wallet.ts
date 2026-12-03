import { decryptToken, encryptToken } from './crypto';
import type { TokenKind, VaultStore } from './store';

export type OwnerKey = { owner: string; login: string; kind: TokenKind; persisted: boolean };

export type Wallet = {
  listOwners(): Promise<OwnerKey[]>;
  put(owner: string, k: { token: string; kind: TokenKind; login: string }): Promise<void>;
  tokenFor(owner: string): Promise<string | null>;
  remove(owner: string): Promise<void>;
  wipe(): Promise<void>;
  /** Drops every memory-only token. Called by Lock. */
  forgetMemoryTokens(): void;
};

/** Generic on purpose; never carries a token. */
export class WalletError extends Error {
  constructor(readonly code: 'locked') {
    super(code);
    this.name = 'WalletError';
  }
}

/** `until` is the unlock window the token was stored under; absent when no vault mode applies (session, no setup). */
type MemEntry = { ownerDisplay: string; login: string; kind: TokenKind; token: string; until?: number };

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

  /**
   * Memory-only tokens follow the vault: in passkey/passphrase mode they work only inside the
   * unlock window and are dropped once it ends or the vault is locked. Session mode has no
   * window (the tab is the window); they only leave on Lock.
   */
  const liveMem = async (): Promise<Map<string, MemEntry>> => {
    const cfg = await store.getConfig();
    if (cfg && cfg.mode !== 'session') {
      const unlocked = await store.getUnlocked();
      for (const [owner, m] of mem) {
        if (!unlocked || (m.until !== undefined && Date.now() >= m.until)) mem.delete(owner);
      }
    }
    return mem;
  };

  return {
    async listOwners() {
      const out = new Map<string, OwnerKey>();
      for (const [owner, m] of await liveMem()) out.set(owner, { owner: m.ownerDisplay, login: m.login, kind: m.kind, persisted: false });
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
        let until: number | undefined;
        if (cfg && cfg.mode !== 'session') {
          const unlocked = await store.getUnlocked();
          if (!unlocked) throw new WalletError('locked');
          until = unlocked.until;
        }
        mem.set(key, { ownerDisplay: owner, login: k.login, kind: k.kind, token: k.token, until });
        await store.deleteToken(key);
      }
    },

    async tokenFor(owner) {
      const key = norm(owner);
      const m = (await liveMem()).get(key);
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

    forgetMemoryTokens() {
      mem.clear();
    },

    async wipe() {
      mem.clear();
      await store.wipe();
    },
  };
}
