// Live updates (spec 7.15, R202-R206). One tab per key asks GitHub for the PR's digest about every 30 seconds and shares
// it with the other tabs; each tab works out for itself what changed against what it has on screen.
import type { OpResult, PollDigest, Thread } from '../../shared/gateway/types';
import { commentTotal } from '../review/threads';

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
  if (!Array.isArray(threads) || threads.length > DIGEST_THREAD_CAP) return false;
  for (let i = 0; i < threads.length; i++) {
    if (!Object.hasOwn(threads, i) || !isDigestThread(threads[i])) return false;
  }
  return true;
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

const WAIT_PREFIX = 'rmd-poll-wait:';

/**
 * Removes the back-off times the poller kept for `owner`'s keys (`<owner>|…`): they name the PRs that user opened (§8.4).
 * Never throws: storage that is missing or denied (a getter that throws SecurityError) is skipped.
 */
export function clearPollWaits(owner: string, storage?: Storage): void {
  const prefix = `${WAIT_PREFIX}${owner}|`;
  try {
    // Resolved here, inside the try: reading a denied `localStorage` throws.
    const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    if (!s) return;
    const keys: string[] = [];
    for (let i = 0; i < s.length; i++) {
      const key = s.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) s.removeItem(key);
  } catch { /* storage is optional */ }
}

/**
 * R202. Starts the poller shared by every tab with the same `key`; returns the function that stops it.
 * Only a visible, active tab contends for leadership (a Web Lock); the leader ticks and broadcasts each digest.
 */
export function startSharedPoller(o: SharedPollerOptions): () => void {
  const base = o.intervalMs ?? POLL_INTERVAL_MS;
  const idleMs = o.idleMs ?? IDLE_MS;
  const name = 'rmd-poll:' + o.key;
  const waitKey = WAIT_PREFIX + o.key;
  let locks = lockManager();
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

  function keepWait(until: number): void {
    waitUntil = Math.max(waitUntil, Math.min(until, Date.now() + MAX_WAIT_MS));
  }

  function readWait(): void {
    try {
      const raw = win?.localStorage.getItem(waitKey);
      if (raw == null) return;
      const stored = Number(raw);
      if (Number.isFinite(stored)) keepWait(stored);
    } catch { /* storage is optional */ }
  }

  function shareWait(until: number): void {
    readWait();
    keepWait(until);
    // Only the leader writes, so a follower handling an old broadcast cannot overwrite a newer wait.
    try { win?.localStorage.setItem(waitKey, String(waitUntil)); } catch { /* storage is optional */ }
    post({ type: 'wait', until: waitUntil });
  }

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
    try {
      if (stopped) return; // drop the result, then release the lock
      if (r !== null && r.ok) {
        interval = base;
        const at = Date.now();
        lastAt = Math.max(lastAt, at);
        post({ type: 'digest', digest: r.data, at });
        deliver(r.data);
      } else {
        const retry = r !== null && r.error.code === 'rate_limited' ? r.error.retryAfterSec : undefined;
        let delay: number;
        if (retry !== undefined && Number.isFinite(retry) && retry > 0) {
          delay = retry * 1000;
        } else {
          interval = Math.min(interval * 2, MAX_BACKOFF_MS);
          delay = interval;
        }
        shareWait(Date.now() + Math.max(base, delay));
      }
    } finally {
      if (releaseAfterTick) { const done = releaseAfterTick; releaseAfterTick = null; done(); }
      if (leader) schedule();
      else evaluate();
    }
  }

  function lead(): void {
    readWait();
    leader = true;
    schedule();
  }

  function locksFailed(): void {
    locks = null;
    lockCtl = null;
    contending = false;
    evaluate();
  }

  function contend(): void {
    contending = true;
    if (!locks) { lead(); return; }
    const ctl = new AbortController();
    lockCtl = ctl;
    let granted: Promise<unknown>;
    try {
      granted = locks.request(name, { signal: ctl.signal }, () => {
        if (stopped || lockCtl !== ctl) return undefined; // given up while the grant was on its way
        return new Promise<void>((resolve) => {
          release = resolve;
          lead();
        });
      });
    } catch {
      locksFailed();
      return;
    }
    void granted.catch((error: unknown) => {
      if (lockCtl !== ctl) return; // already withdrawn
      if (isRecord(error) && error['name'] === 'AbortError') {
        lockCtl = null;
        contending = false;
      } else {
        locksFailed();
      }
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
      keepWait(m.until);
    }
    if (leader) schedule();
  };

  for (const t of ACTIVITY_EVENTS) win?.addEventListener(t, onActivity, { capture: true, passive: true });
  win?.addEventListener('focus', onActivity);
  doc?.addEventListener('visibilitychange', onVisibility);
  channel?.addEventListener('message', onMessage);
  readWait();
  armIdleTimer();
  evaluate();

  return () => {
    if (stopped) return;
    stopped = true;
    relinquish();
    if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
    for (const t of ACTIVITY_EVENTS) win?.removeEventListener(t, onActivity, { capture: true });
    win?.removeEventListener('focus', onActivity);
    doc?.removeEventListener('visibilitychange', onVisibility);
    channel?.removeEventListener('message', onMessage);
    try { channel?.close(); } catch { /* already closed */ }
  };
}

/** R203. The page's baseline from the threads it loaded. O(threads), once per load. */
export function threadDigest(threads: readonly Pick<Thread, 'id' | 'isResolved' | 'comments' | 'skippedReplies'>[]): DigestThread[] {
  return threads.map((t) => ({
    id: t.id,
    isResolved: t.isResolved,
    commentCount: commentTotal(t),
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
  } else if (base.updatedAt !== null && base.updatedAt !== next.updatedAt) {
    // At the cap, threads past the first 100 are seen only through the PR's updatedAt.
    threads = true;
  }
  return { threads, headMoved };
}
