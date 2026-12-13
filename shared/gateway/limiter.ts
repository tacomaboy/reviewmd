import { fail } from './errors';

/** When recent writes started (oldest first), and until when GitHub asked for a pause (0: no pause). Times only. */
export type LimiterState = { starts: number[]; blockedUntil: number };

/**
 * Where a limiter keeps its count when several limiters must share one budget: every gateway frame of the vault
 * origin (R262). `exclusive` runs one function at a time across all of them. Left out, the limiter counts on its own.
 */
export type LimiterShare = {
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  read(): LimiterState;
  write(s: LimiterState): void;
};

const WINDOW_MS = 60_000;
const DEFAULT_HOLD_SEC = 60;

function ownState(): LimiterShare {
  let state: LimiterState = { starts: [], blockedUntil: 0 };
  return {
    exclusive: (fn) => fn(),
    read: () => state,
    write: (s) => { state = s; },
  };
}

/** A gateway answer that says GitHub asked for a pause: seconds to wait, or null. */
function pauseAsked(result: unknown): number | null {
  if (typeof result !== 'object' || result === null) return null;
  const r = result as { ok?: unknown; error?: { code?: unknown; retryAfterSec?: unknown } };
  if (r.ok !== false || typeof r.error !== 'object' || r.error === null || r.error.code !== 'rate_limited') return null;
  const sec = r.error.retryAfterSec;
  return typeof sec === 'number' && Number.isFinite(sec) && sec > 0 ? sec : DEFAULT_HOLD_SEC;
}

/**
 * Runs writes one at a time, at least `minSpacingMs` after the previous write started, at most `maxPerMinute` in any
 * 60 s window. Over the cap it rejects with a `write_cap` GatewayError instead of queueing without bound: at once
 * when the writes already waiting fill the window, and again when the write's turn comes.
 * With `holdOnRateLimit`, a write GitHub answered with `rate_limited` makes every later write reject with
 * `rate_limited` until that answer's retry-after has passed.
 */
export class WriteLimiter {
  private readonly minSpacingMs: number;
  private readonly maxPerMinute: number;
  private readonly holdOnRateLimit: boolean;
  private readonly share: LimiterShare;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private tail: Promise<unknown> = Promise.resolve();
  /** Writes accepted by `run` that have not started yet. */
  private waiting = 0;

  constructor(o: {
    minSpacingMs: number;
    maxPerMinute: number;
    holdOnRateLimit?: boolean;
    share?: LimiterShare;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  }) {
    this.minSpacingMs = o.minSpacingMs;
    this.maxPerMinute = o.maxPerMinute;
    this.holdOnRateLimit = o.holdOnRateLimit === true;
    this.share = o.share ?? ownState();
    this.now = o.now ?? (() => Date.now());
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  run<T>(fn: () => Promise<T>, check?: () => Promise<void>): Promise<T> {
    try {
      this.admit(this.waiting);
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error('refused'));
    }
    this.waiting++;
    let started = false;
    const begin = () => { if (!started) { started = true; this.waiting--; } };
    const job = this.tail.then(() => this.share.exclusive(() => this.start(fn, check, begin))).finally(begin);
    this.tail = job.catch(() => undefined);
    return job;
  }

  /** The shared state with starts older than the window dropped. */
  private state(t: number): LimiterState {
    const s = this.share.read();
    return { starts: s.starts.filter((x) => t - x < WINDOW_MS), blockedUntil: s.blockedUntil };
  }

  /** Throws when a write may not go out now: GitHub's pause is still on, or the window is full counting `ahead` waiting writes. */
  private admit(ahead: number): LimiterState {
    const t = this.now();
    const s = this.state(t);
    if (this.holdOnRateLimit && t < s.blockedUntil) fail('rate_limited', { retryAfterSec: Math.max(1, Math.ceil((s.blockedUntil - t) / 1000)) });
    if (s.starts.length + ahead >= this.maxPerMinute) {
      const oldest = s.starts[0] ?? t;
      fail('write_cap', { retryAfterSec: Math.max(1, Math.ceil((oldest + WINDOW_MS - t) / 1000)) });
    }
    return s;
  }

  private async start<T>(fn: () => Promise<T>, check: (() => Promise<void>) | undefined, begin: () => void): Promise<T> {
    begin();
    const s = this.admit(0);
    const wait = (s.starts.at(-1) ?? -Infinity) + this.minSpacingMs - this.now();
    if (wait > 0) await this.sleep(wait);
    if (check) await check();
    const t = this.now();
    const at = this.state(t);
    at.starts.push(t);
    this.share.write(at);
    const result = await fn();
    const pause = this.holdOnRateLimit ? pauseAsked(result) : null;
    if (pause !== null) {
      const end = this.now();
      const after = this.state(end);
      this.share.write({ starts: after.starts, blockedUntil: Math.max(after.blockedUntil, end + pause * 1000) });
    }
    return result;
  }
}
