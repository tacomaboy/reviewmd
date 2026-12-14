import { CATALOG } from '../../shared/gateway/catalog';
import { WriteLimiter } from '../../shared/gateway/limiter';
import type { CallOptions, Gateway, OpName, OpRequest, OpResult } from '../../shared/gateway/types';
import { GatewayFailure, gwError } from '../../shared/gateway/errors';

const MAX_TRIES = 3;
const DEFAULT_RETRY_SEC = 60;
const MIN_SPACING_MS = 1000;

export type WriteQueueOptions = {
  /** Called with when the retry will happen, and with null once the wait is over. Drives the "slow down" banner. */
  onSlowDown(untilMs: number | null): void;
  limiter?: WriteLimiter;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Wraps either gateway. Writes run one at a time, at least 1 s apart and at most 20 a minute (mode 2's spacing, so
 * the same rule holds in mode 1). A write GitHub answers with `rate_limited` stays at the front of the queue and is
 * retried after the wait; after 3 tries the error goes back to the caller, who keeps the text.
 * F-41: a call's `signal` stops its write before it is sent: while it waits its turn, or during a retry wait. The answer
 * is then `cancelled`. A write already sent cannot be stopped.
 */
/** Waits for `wait`, or less if `signal` aborts first. */
async function untilAborted(wait: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return wait;
  if (signal.aborted) return;
  let onAbort = () => {};
  const aborted = new Promise<void>((resolve) => { onAbort = () => resolve(); });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([wait, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * R289: every write goes with `account`, the account it must run as; reads go as they are, with whatever key the vault
 * holds. The pull request page hands this to what writes, made again only when the account changes, so each write of an
 * action (every write of a submit too) carries the account the page showed when the reader acted, not the one current
 * when it reaches the queue. A write built on a read the vault answered with another account's key names an account
 * that key does not belong to, so the vault refuses it.
 */
export function writesAs(gw: Gateway, account: string): Gateway {
  return {
    call<N extends OpName>(req: OpRequest<N>, opts?: CallOptions): Promise<OpResult<N>> {
      return CATALOG[req.op].write ? gw.call(req, { ...opts, account }) : gw.call(req, opts);
    },
  };
}

export function withWriteQueue(gw: Gateway, o: WriteQueueOptions): Gateway {
  const now = o.now ?? (() => Date.now());
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const limiter = o.limiter ?? new WriteLimiter({ minSpacingMs: 1000, maxPerMinute: 20, now, sleep });

  return {
    async call<N extends OpName>(req: OpRequest<N>, opts?: CallOptions): Promise<OpResult<N>> {
      if (!CATALOG[req.op].write) return gw.call(req);
      const signal = opts?.signal;
      // R289: the account the caller gave (the pull request page's, when the reader acted) goes with every try.
      const pinned: CallOptions | undefined = opts?.account === undefined ? undefined : { account: opts.account };
      const cancelled = (): OpResult<N> => ({ ok: false, error: gwError('cancelled') });
      if (signal?.aborted) return cancelled();
      try {
        return (await limiter.run(async () => {
          let result: OpResult<N> | undefined;
          try {
            for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
              if (signal?.aborted) return cancelled();
              result = await gw.call(req, pinned);
              if (result.ok || result.error.code !== 'rate_limited' || attempt === MAX_TRIES) break;
              // Never sooner than the limiter's own spacing, whatever GitHub says.
              const waitMs = Math.max(MIN_SPACING_MS, (result.error.retryAfterSec ?? DEFAULT_RETRY_SEC) * 1000);
              o.onSlowDown(now() + waitMs);
              await untilAborted(sleep(waitMs), signal);
            }
          } finally {
            o.onSlowDown(null);
          }
          return result!;
        }, async () => { if (signal?.aborted) throw new GatewayFailure(gwError('cancelled')); }));
      } catch (e) {
        if (e instanceof GatewayFailure) return { ok: false, error: e.toError() };
        throw e;
      }
    },
  };
}
