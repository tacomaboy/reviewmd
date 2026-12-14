import { useCallback, useEffect, useRef, useState } from 'react';
import type { Gateway } from '../../shared/gateway/types';
import type { VaultStatus } from '../../shared/vault-protocol';
import { announceAuth, onAuthMessage } from '../auth/broadcast';
import { clearUserData, sendSignOut, userKeyFor } from '../auth/session';
import { clearKeptText } from '../review/kept-text';
import { VAULT_ORIGIN } from '../config';
import { getMode, setMode, type Mode, type UserKey } from '../storage/prefs';
import { createVaultGateway, type VaultGateway } from './vault-client';
import { createWorkerGateway, forgetUnfinishedRenewal, type AuthLostReason, type WorkerGateway } from './worker-gateway';
import { withWriteQueue } from './write-queue';

export type Phase = 'checking' | 'ready' | 'signed-out' | 'check-failed' | 'vault-unavailable';
export type Notice =
  | 'taken-over'
  | 'renew-interrupted'
  | 'expired'
  | 'account-changed'
  | 'signed-out-elsewhere'
  | 'not-revoked'
  | 'vault-keys-remain'
  | 'vault-erased'
  | 'server-unreachable';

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

const LOST_NOTICE: Record<AuthLostReason, Notice> = {
  expired: 'expired',
  taken_over: 'taken-over',
  renew_interrupted: 'renew-interrupted',
  account_changed: 'account-changed',
};

export function useGateway(): GatewayState {
  const [useVault, setUseVault] = useState(() => getMode() === 'vault');
  const [attempt, setAttempt] = useState(0);
  const [core, setCore] = useState<Core>(START);
  const [slowDownUntil, setSlowDownUntil] = useState<number | null>(null);
  const coreRef = useRef<Core>(core);
  coreRef.current = core;
  /** GitHub sign-in only: this page's gateway, so it can be stopped when the sign-in ends elsewhere (F-6). */
  const workerRef = useRef<WorkerGateway | null>(null);
  /** GitHub sign-in only: the GitHub user id this page was loaded for. */
  const uidRef = useRef<number | null>(null);
  /** "Your own key" only: this page's vault gateway, so Sign out can ask it to lock before it goes (F-5). */
  const vaultRef = useRef<VaultGateway | null>(null);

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
          vaultRef.current = vg;
          cleanups.push(() => {
            vg.dispose();
            if (vaultRef.current === vg) vaultRef.current = null;
          });
          const queued = queue(vg); // once per vault gateway: its write queue (and 1 s spacing) must outlive every vault event
          const unavailable = () => { vg.dispose(); set({ phase: 'vault-unavailable', gateway: null, vault: null }); };
          // F-8: everything the app stores under "vault" (recent pull requests, settings) belongs to the keys in the
          // vault. When the vault says nothing is set up, those keys were erased in the Keys window, here or while no tab
          // was open, so that data goes too. If this page saw the vault set up, it was signed in: it signs out as well.
          let sawSetUp = false;
          const readStatus = async () => {
            let vault: VaultStatus;
            try {
              vault = await vg.status();
            } catch {
              unavailable();
              return;
            }
            if (cancelled) return;
            if (vault.configured) {
              sawSetUp = true;
            } else {
              clearUserData('vault');
              if (sawSetUp) {
                setMode(null);
                setSlowDownUntil(null);
                setUseVault(false);
                setCore({ ...START, phase: 'signed-out', notice: 'vault-erased' });
                return;
              }
            }
            set({ phase: 'ready', mode: 'vault', userKey: 'vault', gateway: queued, vault });
          };
          cleanups.push(vg.onEvent((e) => { if (e === 'unavailable') unavailable(); else void readStatus(); }));
          await readStatus();
        },
        () => set({ phase: 'vault-unavailable' }),
      );
    } else {
      const wg = createWorkerGateway();
      workerRef.current = wg;
      cleanups.push(() => {
        wg.end();
        if (workerRef.current === wg) workerRef.current = null;
      });
      cleanups.push(wg.onAuthLost((why) => {
        if (!cancelled) setSlowDownUntil(null);
        set({ phase: 'signed-out', mode: null, gateway: null, userKey: null, login: null, notice: LOST_NOTICE[why] });
      }));
      void wg.restore({ tryRefresh: getMode() === 'worker' }).then((r) => {
        if (cancelled) return;
        if (r.kind === 'in') {
          setMode('worker');
          uidRef.current = r.session.uid;
          set({ phase: 'ready', mode: 'worker', gateway: queue(wg), userKey: userKeyFor('worker', r.session.uid), login: r.session.login, notice: null });
          // Any other tab still showing a different account stops (F-6). One showing this account ignores it.
          announceAuth({ type: 'signed-in', uid: r.session.uid });
        } else if (r.kind === 'out') {
          if (getMode() === 'worker') setMode(null);
          set({ phase: 'signed-out', ...(r.why ? { notice: LOST_NOTICE[r.why] } : {}) });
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

  /**
   * This page stops: its gateway answers signed_out from now on (so a write waiting in the queue never goes out), and
   * the sign-in page shows with `notice`. Nothing is sent and nothing stored is touched.
   */
  const stopHere = useCallback((notice: Notice | null) => {
    workerRef.current?.end();
    uidRef.current = null;
    setSlowDownUntil(null);
    setUseVault(false);
    setCore({ ...START, phase: 'signed-out', notice });
  }, []);

  // Another tab ended the GitHub sign-in, or signed in as someone else: the sign-in cookies are shared, so this page must
  // not go on acting for the account it shows (F-6). Only GitHub sign-in is concerned; "Your own key" never uses them.
  useEffect(() => onAuthMessage((m) => {
    const c = coreRef.current;
    if (c.phase !== 'ready' || c.mode !== 'worker') return;
    const leaving = () => { if (c.userKey) clearKeptText(c.userKey); }; // F-15: this tab's own copy of the account's comment text
    if (m.type === 'signed-out') { leaving(); stopHere('signed-out-elsewhere'); }
    else if (m.uid !== uidRef.current) { leaving(); stopHere('account-changed'); }
  }), [stopHere]);

  const finishSignOut = useCallback((notice: Notice | null) => {
    const key = coreRef.current.userKey;
    if (key) clearUserData(key);
    forgetUnfinishedRenewal();
    setMode(null);
    stopHere(notice);
  }, [stopHere]);

  const signOutWorker = useCallback(async (kind: 'logout' | 'logout-everywhere') => {
    // Nothing more goes out under this sign-in while it is being ended.
    workerRef.current?.end();
    const result = await sendSignOut(kind, undefined, uidRef.current ?? undefined);
    finishSignOut(result === 'unreachable' ? 'server-unreachable' : result === 'not_revoked' ? 'not-revoked' : null);
    announceAuth({ type: 'signed-out' });
  }, [finishSignOut]);

  return {
    ...core,
    slowDownUntil,
    chooseVault,
    retry,
    async signOut() {
      if (core.mode === 'vault') {
        // Lock first, while the frame that does it is still there (F-5): the working key and every key held only in
        // memory are dropped in every vault page, so the next person at this browser meets the locked screen. Erasing
        // the saved keys is a separate step in the Keys window, after its own confirmation.
        await vaultRef.current?.lock();
        finishSignOut('vault-keys-remain');
      } else {
        await signOutWorker('logout');
      }
    },
    async signOutEverywhere() {
      await signOutWorker('logout-everywhere');
    },
  };
}
