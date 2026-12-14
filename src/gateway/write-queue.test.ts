import { describe, expect, test } from 'vitest';
import type { Gateway, GatewayError, OpRequest, OpResult } from '../../shared/gateway/types';
import { withWriteQueue, writesAs } from './write-queue';

type Fake = { call(r: OpRequest): Promise<OpResult> };
const queue = (fake: Fake, o: Parameters<typeof withWriteQueue>[1]) => withWriteQueue(fake as Gateway, o);
const PR = { owner: 'a', repo: 'b', number: 1 };
const write = (n: number): OpRequest => ({ op: 'replyToThread', pr: PR, vars: { threadId: `T${n}`, body: `body ${n}`, expectedPending: false } });
const read: OpRequest = { op: 'getViewer', pr: PR, vars: {} };
const rl = (retryAfterSec?: number): OpResult => ({ ok: false, error: { code: 'rate_limited', message: 'slow', ...(retryAfterSec === undefined ? {} : { retryAfterSec }) } as GatewayError });
const good: OpResult = { ok: true, data: { commentId: 'C', state: 'PENDING' } } as OpResult;

/** A fake clock: `sleep` advances it, so nothing really waits. */
function clock() {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return { now: () => t, sleep: async (ms: number) => { sleeps.push(ms); t += ms; }, sleeps, advance: (ms: number) => { t += ms; } };
}

describe('withWriteQueue', () => {
  test('writes are sent one at a time at least 1000ms apart (three writes)', async () => {
    const c = clock();
    const starts: number[] = [];
    let inFlight = 0, maxInFlight = 0;
    const inner = {
      async call() {
        starts.push(c.now()); inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve(); c.advance(10); inFlight--;
        return good;
      },
    };
    const gw = queue(inner, { onSlowDown() {}, now: c.now, sleep: c.sleep });
    await Promise.all([gw.call(write(1)), gw.call(write(2)), gw.call(write(3))]);
    expect(maxInFlight).toBe(1);
    expect(starts).toHaveLength(3);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(1000);
    expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(1000);
  });

  test('R289: a write carries the account its caller gave on every try, and none when it was given none; reads carry none', async () => {
    const c = clock();
    const seen: Array<[string, unknown]> = [];
    const answers = [rl(30), good, good];
    const inner = { async call(r: OpRequest, opts?: unknown) { seen.push([r.op, opts]); return r.op === 'getViewer' ? good : answers.shift()!; } };
    const gw = queue(inner, { onSlowDown() {}, now: c.now, sleep: c.sleep });
    const signal = new AbortController().signal;
    expect((await gw.call(write(1), { account: 'amy', signal })).ok).toBe(true);
    await gw.call(read);
    await gw.call(write(2)); // the vault refuses a write that names no account
    expect(seen).toEqual([['replyToThread', { account: 'amy' }], ['replyToThread', { account: 'amy' }], ['getViewer', undefined], ['replyToThread', undefined]]);
  });

  test('R289: writesAs stamps every write with the account and keeps its other options; reads go as they are', async () => {
    const seen: Array<[string, unknown]> = [];
    const inner = { async call(r: OpRequest, opts?: unknown) { seen.push([r.op, opts]); return good; } } as Gateway;
    const signal = new AbortController().signal;
    const gw = writesAs(inner, 'amy');
    await gw.call(write(1), { signal });
    await gw.call(write(2));
    await gw.call(read);
    await gw.call(read, { signal });
    expect(seen).toEqual([['replyToThread', { signal, account: 'amy' }], ['replyToThread', { account: 'amy' }], ['getViewer', undefined], ['getViewer', { signal }]]);
  });

  test('reads pass straight through, unqueued and unspaced', async () => {
    const c = clock();
    let n = 0;
    const gw = queue({ async call() { n++; return good; } }, { onSlowDown() {}, now: c.now, sleep: c.sleep });
    await Promise.all([gw.call(read), gw.call(read), gw.call(read)]);
    expect(n).toBe(3);
    expect(c.sleeps).toEqual([]);
  });

  test('a write hitting rate_limited stays queued, is retried after retryAfterSec, and onSlowDown gets the retry time', async () => {
    const c = clock();
    const slow: Array<number | null> = [];
    const answers = [rl(30), good, good];
    const seen: string[] = [];
    const inner = { async call(r: OpRequest) { seen.push((r.vars as { threadId: string }).threadId); return answers.shift()!; } };
    const gw = queue(inner, { onSlowDown: (u) => slow.push(u), now: c.now, sleep: c.sleep });
    const t0 = c.now();
    const [a, b] = await Promise.all([gw.call(write(1)), gw.call(write(2))]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(c.sleeps).toContain(30_000);
    expect(slow[0]).toBe(t0 + 30_000);
    expect(slow.at(-1)).toBeNull(); // banner cleared afterwards
    // the first write is retried before the second is allowed to start
    expect(seen).toEqual(['T1', 'T1', 'T2']);
  });

  test('retryAfterSec defaults to 60 when absent', async () => {
    const c = clock();
    const slow: Array<number | null> = [];
    const answers = [rl(), good];
    const gw = queue({ async call() { return answers.shift()!; } }, { onSlowDown: (u) => slow.push(u), now: c.now, sleep: c.sleep });
    const t0 = c.now();
    await gw.call(write(1));
    expect(slow[0]).toBe(t0 + 60_000);
    expect(c.sleeps).toContain(60_000);
  });

  test('after 3 tries the error is returned (the composer keeps its text)', async () => {
    const c = clock();
    let calls = 0;
    const slow: Array<number | null> = [];
    const gw = queue({ async call() { calls++; return rl(5); } }, { onSlowDown: (u) => slow.push(u), now: c.now, sleep: c.sleep });
    const r = await gw.call(write(1));
    expect(calls).toBe(3);
    expect(r).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
    expect(slow.at(-1)).toBeNull();
  });

  test('other errors are returned at once, without retrying', async () => {
    const c = clock();
    let calls = 0;
    const gw = queue({ async call() { calls++; return { ok: false, error: { code: 'conflict', message: 'm' } } as OpResult; } }, { onSlowDown() {}, now: c.now, sleep: c.sleep });
    expect(await gw.call(write(1))).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect(calls).toBe(1);
  });

  test('a retry waits at least 1000 ms even when GitHub says retryAfterSec is 0', async () => {
    const c = clock();
    const answers = [rl(0), good];
    const gw = queue({ async call() { return answers.shift()!; } }, { onSlowDown() {}, now: c.now, sleep: c.sleep });
    await gw.call(write(1));
    expect(c.sleeps).toContain(1000);
  });

  test('the slow-down banner is cleared even when the inner call throws after a rate_limited answer', async () => {
    const c = clock();
    const slow: Array<number | null> = [];
    const answers: Array<() => OpResult> = [() => rl(5), () => { throw new Error('boom'); }];
    const gw = queue({ async call() { return answers.shift()!(); } }, { onSlowDown: (u) => slow.push(u), now: c.now, sleep: c.sleep });
    await expect(gw.call(write(1))).rejects.toThrow('boom');
    expect(slow.at(-1)).toBeNull();
  });

  test('the client cap (20 per minute) answers write_cap instead of queueing without bound', async () => {
    const c = clock();
    const gw = queue({ async call() { return good; } }, { onSlowDown() {}, now: c.now, sleep: async (ms) => { c.advance(0); void ms; } });
    const results: OpResult[] = [];
    for (let i = 0; i < 21; i++) results.push(await gw.call(write(i)));
    expect(results.slice(0, 20).every((r) => r.ok)).toBe(true);
    expect(results[20]).toMatchObject({ ok: false, error: { code: 'write_cap' } });
  });

  test('F-41: a write cancelled while it waits its turn is never sent', async () => {
    const c = clock();
    const seen: string[] = [];
    let release!: () => void;
    const first = new Promise<void>((resolve) => { release = resolve; });
    const inner = { async call(r: OpRequest) {
      seen.push((r.vars as { threadId: string }).threadId);
      if (seen.length === 1) await first;
      return good;
    } };
    const gw = queue(inner, { onSlowDown() {}, now: c.now, sleep: c.sleep });
    const stop = new AbortController();
    const a = gw.call(write(1));
    const b = gw.call(write(2), { signal: stop.signal });
    const after = gw.call(write(3));
    await Promise.resolve();
    stop.abort();
    release();
    expect(await b).toEqual({ ok: false, error: { code: 'cancelled', message: 'Cancelled before it was sent.' } });
    expect((await a).ok).toBe(true);
    expect((await after).ok).toBe(true);
    expect(seen).toEqual(['T1', 'T3']);
  });

  test('F-41: a write cancelled during a retry wait stops waiting, is not sent again, and clears the banner', async () => {
    const slow: Array<number | null> = [];
    const stop = new AbortController();
    let calls = 0;
    // A real wait that only the abort can end.
    const sleep = (ms: number) => new Promise<void>((resolve) => { if (ms < 60_000) resolve(); });
    const gw = queue({ async call() { calls++; queueMicrotask(() => stop.abort()); return rl(60); } }, { onSlowDown: (u) => slow.push(u), sleep });
    expect(await gw.call(write(1), { signal: stop.signal })).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(calls).toBe(1);
    expect(slow.at(-1)).toBeNull();
  });

  test('F-41: an already cancelled write and reads with a signal', async () => {
    const c = clock();
    let calls = 0;
    const gw = queue({ async call() { calls++; return good; } }, { onSlowDown() {}, now: c.now, sleep: c.sleep });
    const stop = new AbortController();
    stop.abort();
    expect(await gw.call(write(1), { signal: stop.signal })).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    // Reads are never held: the signal is not theirs to stop.
    expect((await gw.call(read, { signal: stop.signal })).ok).toBe(true);
    expect(calls).toBe(1);
  });
});
