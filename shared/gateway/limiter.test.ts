import { describe, expect, test } from 'vitest';
import { WriteLimiter, type LimiterShare, type LimiterState } from './limiter';

function fakeClock() {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: async (ms: number) => { t += ms; },
    advance: (ms: number) => { t += ms; },
  };
}

describe('WriteLimiter', () => {
  test('spaces writes by 1000ms and caps 20 per minute', async () => {
    const c = fakeClock();
    const l = new WriteLimiter({ minSpacingMs: 1000, maxPerMinute: 20, now: c.now, sleep: c.sleep });
    const starts: number[] = [];
    for (let i = 0; i < 20; i++) await l.run(async () => { starts.push(c.now()); });
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(1000);
    await expect(l.run(async () => 'x')).rejects.toMatchObject({ code: 'write_cap' });
    // once the oldest write leaves the 60 s window there is room again
    c.advance(60_000);
    await expect(l.run(async () => 'ok')).resolves.toBe('ok');
  });

  test('runs one write at a time, in order', async () => {
    const c = fakeClock();
    const l = new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 20, now: c.now, sleep: c.sleep });
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const a = l.run(async () => { log.push('a-start'); await gate; log.push('a-end'); });
    const b = l.run(async () => { log.push('b-start'); });
    await Promise.resolve();
    expect(log).toEqual(['a-start']);
    release();
    await Promise.all([a, b]);
    expect(log).toEqual(['a-start', 'a-end', 'b-start']);
  });

  test('a failing write does not block later writes, and still counts toward the cap', async () => {
    const c = fakeClock();
    const l = new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 2, now: c.now, sleep: c.sleep });
    await expect(l.run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(l.run(async () => 1)).resolves.toBe(1);
    await expect(l.run(async () => 2)).rejects.toMatchObject({ code: 'write_cap' });
  });

  test('write_cap carries retryAfterSec until the oldest write leaves the window', async () => {
    const c = fakeClock();
    const l = new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 1, now: c.now, sleep: c.sleep });
    await l.run(async () => 1);
    c.advance(10_000);
    await expect(l.run(async () => 2)).rejects.toMatchObject({ code: 'write_cap', retryAfterSec: 50 });
  });

  test('spacing is measured from the previous write\'s start, not its end (R262)', async () => {
    const c = fakeClock();
    const l = new WriteLimiter({ minSpacingMs: 1000, maxPerMinute: 20, now: c.now, sleep: c.sleep });
    const starts: number[] = [];
    await l.run(async () => { starts.push(c.now()); c.advance(700); }); // the write itself took 700 ms
    await l.run(async () => { starts.push(c.now()); });
    expect(starts[1]! - starts[0]!).toBe(1000);
    c.advance(5000); // a caller that already waited is not made to wait again
    await l.run(async () => { starts.push(c.now()); });
    expect(starts[2]! - starts[1]!).toBe(5000);
  });

  test('ledger 171: a burst over the cap is refused when it is asked for, not after waiting its turn', async () => {
    const c = fakeClock();
    const l = new WriteLimiter({ minSpacingMs: 1000, maxPerMinute: 3, now: c.now, sleep: c.sleep });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const ran: number[] = [];
    const jobs = [1, 2, 3].map((n) => l.run(async () => { await gate; ran.push(n); }));
    // the fourth is refused at once, while the first is still running and nothing else has started
    await expect(l.run(async () => { ran.push(4); })).rejects.toMatchObject({ code: 'write_cap' });
    expect(ran).toEqual([]);
    release();
    await Promise.all(jobs);
    expect(ran).toEqual([1, 2, 3]);
  });
});

describe('holding off after GitHub says slow down (R262)', () => {
  const limited = (retryAfterSec?: number) => ({ ok: false as const, error: { code: 'rate_limited' as const, message: 'm', ...(retryAfterSec === undefined ? {} : { retryAfterSec }) } });

  test('after a rate_limited answer, writes are refused until its retry-after has passed', async () => {
    const c = fakeClock();
    const l = new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 20, now: c.now, sleep: c.sleep, holdOnRateLimit: true });
    await l.run(async () => limited(30));
    let reached = false;
    await expect(l.run(async () => { reached = true; })).rejects.toMatchObject({ code: 'rate_limited', retryAfterSec: 30 });
    c.advance(29_000);
    await expect(l.run(async () => { reached = true; })).rejects.toMatchObject({ code: 'rate_limited', retryAfterSec: 1 });
    expect(reached).toBe(false);
    c.advance(1000);
    await expect(l.run(async () => 'ok')).resolves.toBe('ok');
  });

  test('an answer with no retry-after holds for a minute', async () => {
    const c = fakeClock();
    const l = new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 20, now: c.now, sleep: c.sleep, holdOnRateLimit: true });
    await l.run(async () => limited());
    await expect(l.run(async () => 1)).rejects.toMatchObject({ code: 'rate_limited', retryAfterSec: 60 });
  });

  test('a write that was already waiting its turn is refused too', async () => {
    const c = fakeClock();
    const l = new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 20, now: c.now, sleep: c.sleep, holdOnRateLimit: true });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const first = l.run(async () => { await gate; return limited(10); });
    const second = l.run(async () => 'went out');
    release();
    await first;
    await expect(second).rejects.toMatchObject({ code: 'rate_limited' });
  });

  test('without the option (the Worker, the app queue) nothing is held', async () => {
    const c = fakeClock();
    const l = new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 20, now: c.now, sleep: c.sleep });
    await l.run(async () => limited(30));
    await expect(l.run(async () => 'ok')).resolves.toBe('ok');
  });
});

describe('one budget shared by several limiters (R262: every frame of the vault origin)', () => {
  /** What two frames would share: one stored state, and one lock so only one of them writes at a time. */
  function sharedBudget(): LimiterShare {
    let state: LimiterState = { starts: [], blockedUntil: 0 };
    let tail: Promise<unknown> = Promise.resolve();
    return {
      read: () => structuredClone(state),
      write: (s) => { state = structuredClone(s); },
      exclusive<T>(fn: () => Promise<T>): Promise<T> {
        const job = tail.then(fn);
        tail = job.catch(() => undefined);
        return job;
      },
    };
  }

  test('a new limiter does not get a fresh per-minute budget', async () => {
    const c = fakeClock();
    const share = sharedBudget();
    const make = () => new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 3, now: c.now, sleep: c.sleep, share });
    const first = make();
    for (let i = 0; i < 3; i++) await first.run(async () => i);
    await expect(make().run(async () => 'x')).rejects.toMatchObject({ code: 'write_cap' });
    c.advance(60_000);
    await expect(make().run(async () => 'ok')).resolves.toBe('ok');
  });

  test('spacing and the hold after rate_limited carry across limiters', async () => {
    const c = fakeClock();
    const share = sharedBudget();
    const make = () => new WriteLimiter({ minSpacingMs: 1000, maxPerMinute: 20, now: c.now, sleep: c.sleep, share, holdOnRateLimit: true });
    const starts: number[] = [];
    await make().run(async () => { starts.push(c.now()); });
    await make().run(async () => { starts.push(c.now()); });
    expect(starts[1]! - starts[0]!).toBe(1000);
    await make().run(async () => ({ ok: false, error: { code: 'rate_limited', message: 'm', retryAfterSec: 20 } }));
    await expect(make().run(async () => 1)).rejects.toMatchObject({ code: 'rate_limited' });
  });

  test('two limiters never run their writes at the same time', async () => {
    const c = fakeClock();
    const share = sharedBudget();
    const make = () => new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 20, now: c.now, sleep: c.sleep, share });
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const a = make().run(async () => { log.push('a-start'); await gate; log.push('a-end'); });
    const b = make().run(async () => { log.push('b-start'); });
    await new Promise((r) => setTimeout(r, 0));
    expect(log).toEqual(['a-start']);
    release();
    await Promise.all([a, b]);
    expect(log).toEqual(['a-start', 'a-end', 'b-start']);
  });
});
