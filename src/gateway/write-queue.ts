import { CATALOG } from '../../shared/gateway/catalog';
import { WriteLimiter } from '../../shared/gateway/limiter';
import type { Gateway, OpName, OpRequest, OpResult } from '../../shared/gateway/types';
import { GatewayFailure } from '../../shared/gateway/errors';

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
 */
export function withWriteQueue(gw: Gateway, o: WriteQueueOptions): Gateway {
  const now = o.now ?? (() => Date.now());
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const limiter = o.limiter ?? new WriteLimiter({ minSpacingMs: 1000, maxPerMinute: 20, now, sleep });

  return {
    async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
      if (!CATALOG[req.op].write) return gw.call(req);
      try {
        return (await limiter.run(async () => {
          let result: OpResult<N> | undefined;
          try {
            for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
              result = await gw.call(req);
              if (result.ok || result.error.code !== 'rate_limited' || attempt === MAX_TRIES) break;
              // Never sooner than the limiter's own spacing, whatever GitHub says.
              const waitMs = Math.max(MIN_SPACING_MS, (result.error.retryAfterSec ?? DEFAULT_RETRY_SEC) * 1000);
              o.onSlowDown(now() + waitMs);
              await sleep(waitMs);
            }
          } finally {
            o.onSlowDown(null);
          }
          return result!;
        }));
      } catch (e) {
        if (e instanceof GatewayFailure) return { ok: false, error: e.toError() };
        throw e;
      }
    },
  };
}
