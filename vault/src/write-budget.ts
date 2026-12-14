// One write budget for the whole vault origin (R262). Every gateway frame counts its writes in the same place, so a
// page that makes a new frame does not get a fresh 20 a minute, and a pause GitHub asked for holds in every frame.
// What is stored is times only: when recent writes started and when the pause ends. Nothing about any key.
import type { LimiterShare, LimiterState } from '../../shared/gateway/limiter';

export const BUDGET_KEY = 'rmd-vault-writes';
export const BUDGET_LOCK = 'rmd-vault-write';
const MAX_STARTS = 200;

type BudgetStorage = Pick<Storage, 'getItem' | 'setItem'>;
type BudgetLocks = { request<T>(name: string, fn: () => Promise<T>): Promise<T> };

const EMPTY: LimiterState = { starts: [], blockedUntil: 0 };
const isTime = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;

function parse(raw: string | null): LimiterState | null {
  if (raw === null) return EMPTY;
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== 'object' || v === null) return null;
    const { starts, blockedUntil } = v as { starts?: unknown; blockedUntil?: unknown };
    if (!Array.isArray(starts) || starts.length > MAX_STARTS || !starts.every(isTime) || !isTime(blockedUntil)) return null;
    return { starts: [...starts].sort((a, b) => a - b), blockedUntil };
  } catch {
    return null;
  }
}

/** Both lists, counting a start that is in both once (this frame's own writes are also in the stored list). Sorted. */
function union(a: number[], b: number[]): number[] {
  const count = (xs: number[]) => {
    const m = new Map<number, number>();
    for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
    return m;
  };
  const ca = count(a);
  const out: number[] = [];
  for (const [x, n] of count(b)) ca.set(x, Math.max(ca.get(x) ?? 0, n));
  for (const [x, n] of ca) for (let i = 0; i < n; i++) out.push(x);
  return out.sort((x, y) => x - y);
}

/**
 * `storage` is the vault origin's localStorage and `locks` its Web Locks. Where either is missing or fails, this
 * frame still counts in memory, so the limits hold for it; they are just not shared.
 */
export function createWriteBudget(o: { storage?: BudgetStorage | null; locks?: BudgetLocks | null; now?: () => number }): LimiterShare {
  const now = o.now ?? (() => Date.now());
  let own: LimiterState = EMPTY;

  /** The stricter of what is stored and what this frame saw itself, so clearing the stored value buys nothing here. */
  function read(): LimiterState {
    let stored: LimiterState | null;
    try {
      stored = o.storage ? parse(o.storage.getItem(BUDGET_KEY)) : EMPTY;
    } catch {
      stored = EMPTY;
    }
    // A value that does not read back as ours is treated as a full window: a damaged count must not open the gate.
    if (stored === null) {
      const t = now();
      stored = { starts: Array.from({ length: MAX_STARTS }, () => t), blockedUntil: 0 };
    }
    const t = now();
    // A start "in the future" (the clock was set back) would otherwise block for as long as the clock is behind.
    return { starts: union(stored.starts, own.starts).filter((s) => s <= t), blockedUntil: Math.max(stored.blockedUntil, own.blockedUntil) };
  }

  return {
    read,
    write(s) {
      own = { starts: s.starts.slice(-MAX_STARTS), blockedUntil: s.blockedUntil };
      try {
        o.storage?.setItem(BUDGET_KEY, JSON.stringify(own));
      } catch { /* storage is full or switched off: this frame's own count still applies */ }
    },
    exclusive<T>(fn: () => Promise<T>): Promise<T> {
      if (!o.locks) return fn();
      let ran = false;
      const guarded = () => { ran = true; return fn(); };
      // If the lock cannot be asked for at all, run anyway: refusing every write would be worse than an unshared turn.
      return o.locks.request(BUDGET_LOCK, guarded).catch((e: unknown) => { if (ran) throw e; return fn(); });
    },
  };
}
