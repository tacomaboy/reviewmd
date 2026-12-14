// The session of a real vault page: the vault's BroadcastChannel, plus Web Locks to know whether another vault page
// is already open (so a page that is alone does not wait for an answer that cannot come).
import { CHANNEL_NAME, createVaultSession, type VaultSession } from './session';

/** Held, shared, by every vault page from the moment it has finished starting until it closes. */
const SYNCED_LOCK = 'rmd-vault-synced';

export function createBrowserSession(): VaultSession {
  const locks: LockManager | undefined = typeof navigator === 'undefined' ? undefined : navigator.locks;
  const session = createVaultSession({
    channel: new BroadcastChannel(CHANNEL_NAME),
    async hasPeers() {
      if (!locks) return null;
      try {
        return ((await locks.query()).held ?? []).some((l) => l.name === SYNCED_LOCK);
      } catch {
        return null;
      }
    },
    markSynced() {
      // Never released on purpose: the browser lets go of it when this page closes.
      void locks?.request(SYNCED_LOCK, { mode: 'shared' }, () => new Promise<void>(() => {})).catch(() => {});
    },
  });
  // A page restored from the browser's page cache missed everything said while it was away.
  window.addEventListener('pageshow', (e) => { if (e.persisted) session.resync(); });
  return session;
}
