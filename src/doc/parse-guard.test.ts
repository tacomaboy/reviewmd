import { describe, expect, test, vi } from 'vitest';
import { guardParse, MAX_DOC_BYTES, PARSE_TIMEOUT_MS, type GuardWorker } from './parse-guard';

// A stand-in for the module Worker: the test decides what it answers, and whether it ever does.
function fakeWorker(behaviour: (msg: unknown, w: FakeWorker) => void): FakeWorker {
  return new FakeWorker(behaviour);
}
class FakeWorker implements GuardWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  terminated = false;
  posted: unknown[] = [];
  constructor(private behaviour: (msg: unknown, w: FakeWorker) => void) {}
  postMessage(msg: unknown) { this.posted.push(msg); this.behaviour(msg, this); }
  terminate() { this.terminated = true; }
  reply(data: unknown) { queueMicrotask(() => { if (!this.terminated) this.onmessage?.({ data }); }); }
  fail() { queueMicrotask(() => this.onerror?.({})); }
}

describe('guardParse', () => {
  test('the limits are the agreed ones', () => {
    expect(MAX_DOC_BYTES).toBe(1_048_576);
    expect(PARSE_TIMEOUT_MS).toBe(2000);
  });

  test('1048577 bytes → too_large, and no worker is started', async () => {
    const create = vi.fn();
    expect(await guardParse('a'.repeat(1_048_577), { createWorker: create })).toBe('too_large');
    expect(create).not.toHaveBeenCalled();
  });

  test('size is counted in bytes, not characters', async () => {
    const create = vi.fn();
    // 349526 three-byte characters = 1,048,578 bytes but only 349,526 characters
    expect(await guardParse('€'.repeat(349_526), { createWorker: create })).toBe('too_large');
    expect(create).not.toHaveBeenCalled();
  });

  test('exactly 1048576 bytes is parsed', async () => {
    const w = fakeWorker((_m, w) => w.reply({ ok: true }));
    expect(await guardParse('a'.repeat(1_048_576), { createWorker: () => w })).toBe('ok');
    expect(w.posted).toHaveLength(1);
  });

  test('a worker that answers ok → ok, and the worker is always terminated', async () => {
    const w = fakeWorker((_m, w) => w.reply({ ok: true }));
    expect(await guardParse('# hi\n', { createWorker: () => w })).toBe('ok');
    expect(w.terminated).toBe(true);
  });

  test('pathological nesting: a worker that never answers → timeout after 2000 ms, worker terminated', async () => {
    vi.useFakeTimers();
    try {
      const w = fakeWorker(() => { /* spins forever */ });
      const p = guardParse('>'.repeat(100_000) + ' x', { createWorker: () => w });
      await vi.advanceTimersByTimeAsync(1999);
      expect(w.terminated).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(await p).toBe('timeout');
      expect(w.terminated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a worker that crashes (or answers not-ok) counts as too complex: timeout', async () => {
    const crash = fakeWorker((_m, w) => w.fail());
    expect(await guardParse('x', { createWorker: () => crash })).toBe('timeout');
    expect(crash.terminated).toBe(true);
    const notOk = fakeWorker((_m, w) => w.reply({ ok: false }));
    expect(await guardParse('x', { createWorker: () => notOk })).toBe('timeout');
    const junk = fakeWorker((_m, w) => w.reply('hello'));
    expect(await guardParse('x', { createWorker: () => junk })).toBe('timeout');
  });

  test('a worker that cannot even be created counts as timeout, not a thrown error', async () => {
    expect(await guardParse('x', { createWorker: () => { throw new Error('no workers'); } })).toBe('timeout');
  });

  test('a late answer after the timeout changes nothing', async () => {
    vi.useFakeTimers();
    try {
      const w = fakeWorker(() => {});
      const p = guardParse('x', { createWorker: () => w, timeoutMs: 50 });
      await vi.advanceTimersByTimeAsync(60);
      expect(await p).toBe('timeout');
      w.onmessage?.({ data: { ok: true } });
    } finally {
      vi.useRealTimers();
    }
  });
});
