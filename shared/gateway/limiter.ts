import { fail } from './errors';

/**
 * Runs writes one at a time, at least `minSpacingMs` apart, at most `maxPerMinute` in any 60 s window.
 * Over the cap it rejects with a `write_cap` GatewayError instead of queueing without bound.
 */
export class WriteLimiter {
  private readonly minSpacingMs: number;
  private readonly maxPerMinute: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private tail: Promise<unknown> = Promise.resolve();
  private starts: number[] = [];
  private lastStart = -Infinity;

  constructor(o: { minSpacingMs: number; maxPerMinute: number; now?: () => number; sleep?: (ms: number) => Promise<void> }) {
    this.minSpacingMs = o.minSpacingMs;
    this.maxPerMinute = o.maxPerMinute;
    this.now = o.now ?? (() => Date.now());
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  run<T>(fn: () => Promise<T>, check?: () => Promise<void>): Promise<T> {
    const job = this.tail.then(() => this.start(fn, check));
    this.tail = job.catch(() => undefined);
    return job;
  }

  private async start<T>(fn: () => Promise<T>, check?: () => Promise<void>): Promise<T> {
    const t0 = this.now();
    this.starts = this.starts.filter((s) => t0 - s < 60_000);
    if (this.starts.length >= this.maxPerMinute) {
      const oldest = this.starts[0] ?? t0;
      fail('write_cap', { retryAfterSec: Math.max(1, Math.ceil((oldest + 60_000 - t0) / 1000)) });
    }
    const wait = this.lastStart + this.minSpacingMs - t0;
    if (wait > 0) await this.sleep(wait);
    if (check) await check();
    this.lastStart = this.now();
    this.starts.push(this.lastStart);
    return fn();
  }
}
