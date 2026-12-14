import { decryptToken, encryptToken } from './crypto';
import type { TokenKind, VaultStore } from './store';

export type OwnerKey = { owner: string; login: string; kind: TokenKind; persisted: boolean };

export type Wallet = {
  listOwners(): Promise<OwnerKey[]>;
  put(owner: string, k: { token: string; kind: TokenKind; login: string }): Promise<void>;
  tokenFor(owner: string): Promise<string | null>;
  /** The owner's key with the account it belongs to, read together (R289). */
  keyFor(owner: string): Promise<{ token: string; login: string } | null>;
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

const norm = (owner: string) => owner.toLowerCase();
/** Binds a ciphertext to its owner and kind: moving the record elsewhere breaks decryption. */
const aadFor = (owner: string, kind: TokenKind) => `v1|${norm(owner)}|${kind}`;

/**
 * Tokens that are not persisted (session mode, no setup yet, classic without `persistClassic`) live only in the
 * page's session (memory), which also shares them with the other open vault pages. In passkey/passphrase mode they
 * carry their unlock window's `until` and go when it ends or the vault is locked (R57). Session mode has no window:
 * they go on Lock, or when the last vault page closes.
 */
export function createWallet(store: VaultStore): Wallet {
  const session = store.session;

  async function keyFor(owner: string): Promise<{ token: string; login: string } | null> {
    const key = norm(owner);
    await session.whenReady();
    const m = session.memToken(key);
    if (m) return { token: m.token, login: m.login };
    const rec = (await store.listTokens()).find((t) => t.owner === key);
    if (!rec) return null;
    const unlocked = await store.getUnlocked();
    if (!unlocked) return null;
    let token: string;
    try {
      token = await decryptToken(unlocked.key, rec, aadFor(rec.owner, rec.kind));
    } catch {
      return null;
    }
    // Locked (or unlocked again) while the key was being decrypted: what was read belongs to a window that has ended.
    // Nothing is awaited after this check, so the gateway's last key check before a write sends is as late as it can be.
    return session.getUnlocked() === unlocked ? { token, login: rec.login } : null;
  }

  return {
    async listOwners() {
      await session.whenReady();
      const out = new Map<string, OwnerKey>();
      for (const m of session.memTokens()) out.set(norm(m.owner), { owner: m.owner, login: m.login, kind: m.kind, persisted: false });
      // A memory copy is the key keyFor uses, so it is the one listed (R289: the account the app is told is the one whose
      // key runs its writes). Both exist only briefly, when two Keys pages save for one owner at once.
      for (const t of await store.listTokens()) {
        if (!out.has(t.owner)) out.set(t.owner, { owner: t.ownerDisplay, login: t.login, kind: t.kind, persisted: true });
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
        session.removeMem(owner); // a saved key replaces any memory copy, in every page
      } else {
        let until: number | null = null;
        if (cfg && cfg.mode !== 'session') {
          const unlocked = await store.getUnlocked();
          if (!unlocked) throw new WalletError('locked');
          until = unlocked.until;
        }
        await store.deleteToken(key);
        session.putMem({ owner, login: k.login, kind: k.kind, token: k.token, until });
      }
    },

    async tokenFor(owner) {
      return (await keyFor(owner))?.token ?? null;
    },

    keyFor,

    async remove(owner) {
      session.removeMem(owner);
      await store.deleteToken(norm(owner));
    },

    async wipe() {
      await store.wipe(); // locks every page first, which also drops the memory-only tokens
    },
  };
}
