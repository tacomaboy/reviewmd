// Live updates (spec 7.15, R202-R206). One tab per key asks GitHub for the PR's digest about every 30 seconds and shares
// it with the other tabs; each tab works out for itself what changed against what it has on screen.
import type { OpResult, PollDigest, Thread } from '../../shared/gateway/types';

export const POLL_INTERVAL_MS = 30_000;
export const IDLE_MS = 600_000;
export const MAX_BACKOFF_MS = 300_000;
/** The pollPr query reads at most this many threads. */
export const DIGEST_THREAD_CAP = 100;
/** A wait from GitHub or another tab is never kept longer than this. */
const MAX_WAIT_MS = 3_600_000;

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;

export type DigestThread = PollDigest['threads'][number];

export type SharedPollerOptions = {
  key: string;
  intervalMs?: number;
  idleMs?: number;
  tick(): Promise<OpResult<'pollPr'>>;
  onDigest(d: PollDigest): void;
  /** Tests: replaces the built-in check of user activity. */
  isIdle?: () => boolean;
  /** Tests: replaces `document.visibilityState === 'visible'`, so two pollers in one page can differ. */
  isVisible?: () => boolean;
};

type Message = { type: 'digest'; digest: PollDigest; at: number } | { type: 'wait'; until: number };

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const hasExactKeys = (x: Record<string, unknown>, keys: string[]) => {
  const own = Object.keys(x);
  return own.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(x, k));
};
const isDigestThread = (x: unknown): x is DigestThread =>
  isRecord(x) && typeof x['id'] === 'string' && typeof x['isResolved'] === 'boolean'
  && typeof x['commentCount'] === 'number' && typeof x['lastUpdated'] === 'string';

function isDigest(x: unknown): x is PollDigest {
  if (!isRecord(x) || typeof x['headOid'] !== 'string' || typeof x['updatedAt'] !== 'string') return false;
  const threads = x['threads'];
  return Array.isArray(threads) && threads.length <= DIGEST_THREAD_CAP && threads.every(isDigestThread);
}

/** Only `{ type: 'digest', digest, at }` and `{ type: 'wait', until }`, exactly. Anything else is ignored. */
function readMessage(x: unknown): Message | null {
  if (!isRecord(x)) return null;
  if (x['type'] === 'digest' && hasExactKeys(x, ['type', 'digest', 'at'])
    && typeof x['at'] === 'number' && Number.isFinite(x['at']) && isDigest(x['digest'])) {
    return { type: 'digest', digest: x['digest'], at: x['at'] };
  }
  if (x['type'] === 'wait' && hasExactKeys(x, ['type', 'until']) && typeof x['until'] === 'number' && Number.isFinite(x['until'])) {
    return { type: 'wait', until: x['until'] };
  }
  return null;
}

function openChannel(name: string): BroadcastChannel | null {
  try {
    return typeof BroadcastChannel === 'function' ? new BroadcastChannel(name) : null;
  } catch {
    return null;
  }
}

function lockManager(): LockManager | null {
  try {
    return typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function' ? navigator.locks : null;
  } catch {
    return null;
  }
}

/**
 * R202. Starts the poller shared by every tab with the same `key`; returns the function that stops it.
 * Only a visible, active tab contends for leadership (a Web Lock); the leader ticks and broadcasts each digest.
 */
export function startSharedPoller(o: SharedPollerOptions): () => void {
  const base = o.intervalMs ?? POLL_INTERVAL_MS;
  const idleMs = o.idleMs ?? IDLE_MS;
  const name = 'rmd-poll:' + o.key;
  const locks = lockManager();
  const channel = openChannel(name);
  const win = typeof window !== 'undefined' ? window : null;
  const doc = typeof document !== 'undefined' ? document : null;

  let stopped = false;
  /** The current interval: `base`, doubled on failures up to MAX_BACKOFF_MS. */
  let interval = base;
  /** The latest `at` seen or produced; the first tick is one interval after start. */
  let lastAt = Date.now();
  /** The earliest next tick after a back-off (this tab's or another's). */
  let waitUntil = 0;
  let lastActivity = Date.now();

  /** Contending for the lock (pending or held), or leading without locks. */
  let contending = false;
  let leader = false;
  let lockCtl: AbortController | null = null;
  /** Ends the held lock's callback, releasing it. */
  let release: (() => void) | null = null;
  /** A lock given up mid-tick, released when that tick ends so two tabs never tick at once. */
  let releaseAfterTick: (() => void) | null = null;
  let ticking = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** The latest digest that arrived while hidden. */
  let pending: PollDigest | null = null;

  const visible = () => (o.isVisible ? o.isVisible() : doc === null || doc.visibilityState === 'visible');
  const idle = () => (o.isIdle ? o.isIdle() : Date.now() - lastActivity >= idleMs);
  const post = (m: Message) => { try { channel?.postMessage(m); } catch { /* nothing to tell */ } };
  const clampWait = (until: number) => Math.min(until, Date.now() + MAX_WAIT_MS);

  function deliver(d: PollDigest): void {
    if (stopped) return;
    if (!visible()) { pending = d; return; }
    pending = null;
    o.onDigest(d);
  }

  function clearTimer(): void {
    if (timer !== null) { clearTimeout(timer); timer = null; }
  }

  function schedule(): void {
    clearTimer();
    if (stopped || !leader || ticking) return;
    const at = Math.max(lastAt + interval, waitUntil);
    timer = setTimeout(() => { void fire(); }, Math.max(0, at - Date.now()));
  }

  async function fire(): Promise<void> {
    timer = null;
    if (stopped || !leader || ticking) return;
    if (!visible() || idle()) { evaluate(); return; }
    if (Date.now() < Math.max(lastAt + interval, waitUntil)) { schedule(); return; }
    ticking = true;
    let r: OpResult<'pollPr'> | null;
    try {
      r = await o.tick();
    } catch {
      r = null;
    }
    ticking = false;
    if (stopped) return; // stop already released everything; a late result is dropped
    if (r !== null && r.ok) {
      interval = base;
      const at = Date.now();
      lastAt = at;
      post({ type: 'digest', digest: r.data, at });
      deliver(r.data);
    } else {
      const retry = r !== null && r.error.code === 'rate_limited' ? r.error.retryAfterSec : undefined;
      if (retry !== undefined && Number.isFinite(retry) && retry > 0) {
        waitUntil = clampWait(Date.now() + retry * 1000);
      } else {
        interval = Math.min(interval * 2, MAX_BACKOFF_MS);
        waitUntil = Date.now() + interval;
      }
      post({ type: 'wait', until: waitUntil });
    }
    if (releaseAfterTick) { const done = releaseAfterTick; releaseAfterTick = null; done(); }
    if (leader) schedule();
    else evaluate();
  }

  function contend(): void {
    contending = true;
    if (!locks) { leader = true; schedule(); return; }
    const ctl = new AbortController();
    lockCtl = ctl;
    let granted: Promise<unknown>;
    try {
      granted = locks.request(name, { signal: ctl.signal }, () => {
        if (stopped || lockCtl !== ctl) return undefined; // given up while the grant was on its way
        return new Promise<void>((resolve) => {
          release = resolve;
          leader = true;
          schedule();
        });
      });
    } catch {
      // A lock manager that refuses outright: act as our own leader rather than never polling.
      lockCtl = null;
      leader = true;
      schedule();
      return;
    }
    granted.catch(() => {
      // Aborted while waiting (expected), or refused: let the next event try again.
      if (lockCtl === ctl) { lockCtl = null; contending = false; }
    });
  }

  function relinquish(): void {
    clearTimer();
    contending = false;
    leader = false;
    if (lockCtl) { lockCtl.abort(); lockCtl = null; }
    if (release) {
      const r = release;
      release = null;
      if (ticking) releaseAfterTick = r;
      else r();
    }
  }

  /** Brings leadership in line with whether this tab is visible and active. */
  function evaluate(): void {
    if (stopped) return;
    const isVisible = visible();
    if (isVisible && !idle()) {
      if (!contending) contend();
    } else if (contending) {
      relinquish();
    }
    if (isVisible && pending !== null) deliver(pending);
  }

  function armIdleTimer(): void {
    if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
    if (stopped || o.isIdle) return;
    const left = lastActivity + idleMs - Date.now();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (stopped) return;
      if (Date.now() - lastActivity >= idleMs) evaluate(); // now idle: gives up leadership; activity re-arms
      else armIdleTimer();
    }, Math.max(0, left));
  }

  const onActivity = () => {
    if (stopped) return;
    const wasIdle = idleTimer === null;
    lastActivity = Date.now();
    if (wasIdle) armIdleTimer();
    if (!contending || pending !== null) evaluate();
  };
  const onVisibility = () => evaluate();
  const onMessage = (e: MessageEvent) => {
    if (stopped) return;
    const m = readMessage(e.data);
    if (m === null) return;
    if (m.type === 'digest') {
      lastAt = Math.max(lastAt, Math.min(m.at, Date.now()));
      deliver(m.digest);
    } else {
      waitUntil = clampWait(m.until);
    }
    if (leader) schedule();
  };

  for (const t of ACTIVITY_EVENTS) win?.addEventListener(t, onActivity, { capture: true, passive: true });
  win?.addEventListener('focus', onActivity);
  doc?.addEventListener('visibilitychange', onVisibility);
  channel?.addEventListener('message', onMessage);
  armIdleTimer();
  evaluate();

  return () => {
    if (stopped) return;
    relinquish();
    stopped = true;
    if (releaseAfterTick) { const r = releaseAfterTick; releaseAfterTick = null; r(); }
    clearTimer();
    if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
    for (const t of ACTIVITY_EVENTS) win?.removeEventListener(t, onActivity, { capture: true });
    win?.removeEventListener('focus', onActivity);
    doc?.removeEventListener('visibilitychange', onVisibility);
    try { channel?.close(); } catch { /* already closed */ }
  };
}

/** R203. The page's baseline from the threads it loaded. O(threads), once per load. */
export function threadDigest(threads: readonly Pick<Thread, 'id' | 'isResolved' | 'comments'>[]): DigestThread[] {
  return threads.map((t) => ({
    id: t.id,
    isResolved: t.isResolved,
    commentCount: t.comments.length,
    lastUpdated: t.comments.at(-1)?.updatedAt ?? '',
  }));
}

/** What the page has: the threads, and the PR's `updatedAt` when it came from a digest (null after a load). */
export type DigestBase = { updatedAt: string | null; threads: readonly DigestThread[] };

/** R203. Whether the threads changed against `base`, and the new head if it is not the one the page loaded. */
export function digestChange(base: DigestBase, next: PollDigest, loadedHead: string): { threads: boolean; headMoved: string | null } {
  const headMoved = next.headOid.toLowerCase() !== loadedHead.toLowerCase() ? next.headOid : null;
  const known = new Map<string, DigestThread>();
  for (const t of base.threads) known.set(t.id, t);
  let threads = false;
  let idsDiffer = false;
  const seen = new Set<string>();
  for (const t of next.threads) {
    seen.add(t.id);
    const b = known.get(t.id);
    if (b === undefined) { idsDiffer = true; continue; }
    if (b.isResolved !== t.isResolved || b.commentCount !== t.commentCount || b.lastUpdated !== t.lastUpdated) threads = true;
  }
  if (next.threads.length < DIGEST_THREAD_CAP) {
    if (idsDiffer || seen.size !== known.size) threads = true;
  } else if (base.updatedAt === null || base.updatedAt !== next.updatedAt) {
    // At the cap, threads past the first 100 are seen only through the PR's updatedAt.
    threads = true;
  }
  return { threads, headMoved };
}
