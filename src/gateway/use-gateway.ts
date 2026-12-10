import { useCallback, useEffect, useRef, useState } from 'react';
import type { Gateway } from '../../shared/gateway/types';
import type { VaultStatus } from '../../shared/vault-protocol';
import { clearUserData, sendSignOut, userKeyFor } from '../auth/session';
import { VAULT_ORIGIN } from '../config';
import { getMode, setMode, type Mode, type UserKey } from '../storage/prefs';
import { createVaultGateway, type VaultGateway } from './vault-client';
import { createWorkerGateway } from './worker-gateway';
import { withWriteQueue } from './write-queue';

export type Phase = 'checking' | 'ready' | 'signed-out' | 'check-failed' | 'vault-unavailable';
export type Notice = 'taken-over' | 'expired' | 'vault-keys-remain' | 'server-unreachable';

export type GatewayState = {
  phase: Phase;
  mode: Mode | null;
  gateway: Gateway | null;
  /** The key for this person's stored data: `gh:<id>` or `vault`. Null when nobody is signed in. */
  userKey: UserKey | null;
  login: string | null;
  /** Vault mode only: what the vault last said about its keys. */
  vault: VaultStatus | null;
  notice: Notice | null;
  /** When GitHub asked for a pause to end, if one is on. */
  slowDownUntil: number | null;
  /** Switch to "your own key". The caller opens the key window from the same click. */
  chooseVault(): void;
  /** Check again after "couldn't check" or "vault isn't responding". */
  retry(): void;
  /** Ends this person's session on this device and clears what the app stored for them. */
  signOut(): Promise<void>;
  /** Worker mode: also removes Review-MD's access on GitHub for every device. */
  signOutEverywhere(): Promise<void>;
};

type Core = Pick<GatewayState, 'phase' | 'mode' | 'gateway' | 'userKey' | 'login' | 'vault' | 'notice'>;
const START: Core = { phase: 'checking', mode: null, gateway: null, userKey: null, login: null, vault: null, notice: null };

export function useGateway(): GatewayState {
  const [useVault, setUseVault] = useState(() => getMode() === 'vault');
  const [attempt, setAttempt] = useState(0);
  const [core, setCore] = useState<Core>(START);
  const [slowDownUntil, setSlowDownUntil] = useState<number | null>(null);
  const userKeyRef = useRef<UserKey | null>(null);
  userKeyRef.current = core.userKey;

  useEffect(() => {
    let cancelled = false;
    const cleanups: Array<() => void> = [];
    const set = (c: Partial<Core>) => { if (!cancelled) setCore((prev) => ({ ...prev, ...c })); };
    const queue = (g: Gateway) => withWriteQueue(g, { onSlowDown: (u) => { if (!cancelled) setSlowDownUntil(u); } });
    setCore((prev) => ({ ...START, notice: prev.notice }));

    if (useVault) {
      void createVaultGateway({ vaultOrigin: VAULT_ORIGIN, appOrigin: location.origin, mount: document.body }).then(
        async (vg: VaultGateway) => {
          if (cancelled) { vg.dispose(); return; }
          cleanups.push(() => vg.dispose());
          const queued = queue(vg); // once per vault gateway: its write queue (and 1 s spacing) must outlive every vault event
          const unavailable = () => { vg.dispose(); set({ phase: 'vault-unavailable', gateway: null, vault: null }); };
          const readStatus = async () => {
            try {
              const vault = await vg.status();
              set({ phase: 'ready', mode: 'vault', userKey: 'vault', gateway: queued, vault });
            } catch {
              unavailable();
            }
          };
          cleanups.push(vg.onEvent((e) => { if (e === 'unavailable') unavailable(); else void readStatus(); }));
          await readStatus();
        },
        () => set({ phase: 'vault-unavailable' }),
      );
    } else {
      const wg = createWorkerGateway();
      cleanups.push(wg.onAuthLost((why) => {
        if (!cancelled) setSlowDownUntil(null);
        set({ phase: 'signed-out', mode: null, gateway: null, userKey: null, login: null, notice: why === 'taken_over' ? 'taken-over' : 'expired' });
      }));
      void wg.restore({ tryRefresh: getMode() === 'worker' }).then((r) => {
        if (cancelled) return;
        if (r.kind === 'in') {
          setMode('worker');
          set({ phase: 'ready', mode: 'worker', gateway: queue(wg), userKey: userKeyFor('worker', r.session.uid), login: r.session.login, notice: null });
        } else if (r.kind === 'out') {
          if (getMode() === 'worker') setMode(null);
          set({ phase: 'signed-out', ...(r.takenOver ? { notice: 'taken-over' as const } : {}) });
        } else {
          // Could not check: never treated as signed out, and nothing is cleared.
          set({ phase: 'check-failed' });
        }
      });
    }
    return () => { cancelled = true; cleanups.forEach((c) => c()); };
  }, [useVault, attempt]);

  const chooseVault = useCallback(() => { setMode('vault'); setUseVault(true); setAttempt((n) => n + 1); }, []);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  const finishSignOut = useCallback((notice: Notice | null) => {
    const key = userKeyRef.current;
    if (key) clearUserData(key);
    setMode(null);
    setSlowDownUntil(null);
    setUseVault(false);
    setCore({ ...START, phase: 'signed-out', notice });
  }, []);

  const signOutWorker = useCallback(async (kind: 'logout' | 'logout-everywhere') => {
    const ok = await sendSignOut(kind);
    finishSignOut(ok ? null : 'server-unreachable');
  }, [finishSignOut]);

  return {
    ...core,
    slowDownUntil,
    chooseVault,
    retry,
    async signOut() {
      // The app cannot erase keys saved in the vault: that happens in the Keys window, after its own confirmation.
      if (core.mode === 'vault') finishSignOut('vault-keys-remain');
      else await signOutWorker('logout');
    },
    async signOutEverywhere() {
      await signOutWorker('logout-everywhere');
    },
  };
}
