import { describe, expect, test } from 'vitest';
import { WriteLimiter } from '../../shared/gateway/limiter';
import { BUDGET_KEY, createWriteBudget } from './write-budget';

function fakeClock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms: number) => { t += ms; }, advance: (ms: number) => { t += ms; } };
}
function fakeStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, raw: m };
}
/** Web Locks, reduced to what the budget uses: one holder at a time per name. */
function fakeLocks() {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    request<T>(_name: string, fn: () => Promise<T>): Promise<T> {
      const job = tail.then(fn);
      tail = job.catch(() => undefined);
      return job;
    },
  };
}

/** A gateway frame's limiter, as gateway-main builds it. */
function frame(c: ReturnType<typeof fakeClock>, storage: ReturnType<typeof fakeStorage> | null, locks: ReturnType<typeof fakeLocks> | null) {
  return new WriteLimiter({
    minSpacingMs: 1000, maxPerMinute: 20, holdOnRateLimit: true, now: c.now, sleep: c.sleep,
    share: createWriteBudget({ storage, locks, now: c.now }),
  });
}

describe('the vault origin\'s one write budget (F-12, R262)', () => {
  test('a new frame does not get a fresh budget: 20 writes a minute across all of them', async () => {
    const c = fakeClock();
    const storage = fakeStorage();
    const locks = fakeLocks();
    for (let i = 0; i < 20; i++) await frame(c, storage, locks).run(async () => i); // a new frame for every write
    await expect(frame(c, storage, locks).run(async () => 'x')).rejects.toMatchObject({ code: 'write_cap' });
    c.advance(60_000);
    await expect(frame(c, storage, locks).run(async () => 'ok')).resolves.toBe('ok');
  });

  test('writes from different frames are a second apart, measured from the last start', async () => {
    const c = fakeClock();
    const storage = fakeStorage();
    const locks = fakeLocks();
    const starts: number[] = [];
    await frame(c, storage, locks).run(async () => { starts.push(c.now()); });
    await frame(c, storage, locks).run(async () => { starts.push(c.now()); });
    expect(starts[1]! - starts[0]!).toBe(1000);
  });

  test('a pause GitHub asked for holds in a frame made afterwards', async () => {
    const c = fakeClock();
    const storage = fakeStorage();
    const locks = fakeLocks();
    await frame(c, storage, locks).run(async () => ({ ok: false, error: { code: 'rate_limited', message: 'm', retryAfterSec: 45 } }));
    let reached = false;
    await expect(frame(c, storage, locks).run(async () => { reached = true; })).rejects.toMatchObject({ code: 'rate_limited', retryAfterSec: 45 });
    expect(reached).toBe(false);
    c.advance(45_000);
    await expect(frame(c, storage, locks).run(async () => 'ok')).resolves.toBe('ok');
  });

  test('only times are stored: no owner, login or key', async () => {
    const c = fakeClock();
    const storage = fakeStorage();
    await frame(c, storage, fakeLocks()).run(async () => 1);
    expect([...storage.raw.keys()]).toEqual([BUDGET_KEY]);
    expect(JSON.parse(storage.raw.get(BUDGET_KEY)!)).toEqual({ starts: [1_000_000], blockedUntil: 0 });
  });

  test('a stored value that is damaged closes the gate instead of opening it', async () => {
    const c = fakeClock();
    const storage = fakeStorage();
    for (const bad of ['{', '[]', '{"starts":"x","blockedUntil":0}', '{"starts":[1],"blockedUntil":"soon"}', 'null']) {
      storage.setItem(BUDGET_KEY, bad);
      await expect(frame(c, storage, fakeLocks()).run(async () => 1)).rejects.toMatchObject({ code: 'write_cap' });
    }
  });

  test('clearing the stored value does not reset a frame that has already counted', async () => {
    const c = fakeClock();
    const storage = fakeStorage();
    const l = frame(c, storage, fakeLocks());
    for (let i = 0; i < 20; i++) await l.run(async () => i);
    storage.raw.clear();
    await expect(l.run(async () => 'x')).rejects.toMatchObject({ code: 'write_cap' });
  });

  test('without storage or locks a frame still limits itself', async () => {
    const c = fakeClock();
    const l = frame(c, null, null);
    for (let i = 0; i < 20; i++) await l.run(async () => i);
    await expect(l.run(async () => 'x')).rejects.toMatchObject({ code: 'write_cap' });
  });

  test('storage that throws, or a lock that cannot be asked for, does not stop writes', async () => {
    const c = fakeClock();
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, raw: new Map<string, string>() };
    const noLocks = { request: async () => { throw new Error('denied'); } };
    const l = new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 2, now: c.now, sleep: c.sleep, share: createWriteBudget({ storage: broken, locks: noLocks, now: c.now }) });
    await expect(l.run(async () => 'a')).resolves.toBe('a');
    await expect(l.run(async () => 'b')).resolves.toBe('b');
    await expect(l.run(async () => 'c')).rejects.toMatchObject({ code: 'write_cap' });
  });

  test('a write that fails inside its turn is not run a second time', async () => {
    const c = fakeClock();
    let runs = 0;
    const l = frame(c, fakeStorage(), fakeLocks());
    await expect(l.run(async () => { runs++; throw new Error('boom'); })).rejects.toThrow('boom');
    expect(runs).toBe(1);
  });
});
