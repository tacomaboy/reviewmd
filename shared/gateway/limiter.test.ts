import { describe, expect, test } from 'vitest';
import { WriteLimiter } from './limiter';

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
});
