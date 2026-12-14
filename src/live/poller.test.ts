// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { OpResult, PollDigest, Thread } from '../../shared/gateway/types';
import { digestChange, startSharedPoller, threadDigest, type DigestBase, type DigestThread, type SharedPollerOptions } from './poller';

// --- An in-test Web Locks manager: `request` with `signal`, the lock held until the callback's promise settles. ---
type Waiter = { name: string; cb: (lock: unknown) => unknown; resolve(v: unknown): void; reject(e: unknown): void };
class FakeLocks {
  private held = new Set<string>();
  private queue: Waiter[] = [];
  get waiting(): number { return this.queue.length; }
  request(name: string, options: { signal?: AbortSignal }, cb: (lock: unknown) => unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const aborted = () => new DOMException('The request was aborted', 'AbortError');
      if (options.signal?.aborted) { reject(aborted()); return; }
      const w: Waiter = { name, cb, resolve, reject };
      options.signal?.addEventListener('abort', () => {
        const i = this.queue.indexOf(w);
        if (i >= 0) { this.queue.splice(i, 1); reject(aborted()); }
      }, { once: true });
      this.queue.push(w);
      this.pump();
    });
  }
  private pump(): void {
    for (const w of [...this.queue]) {
      if (this.held.has(w.name)) continue;
      this.queue.splice(this.queue.indexOf(w), 1);
      this.held.add(w.name);
      void Promise.resolve().then(() => w.cb({ name: w.name, mode: 'exclusive' })).then(
        (v) => { this.held.delete(w.name); w.resolve(v); this.pump(); },
        (e) => { this.held.delete(w.name); w.reject(e); this.pump(); },
      );
    }
  }
}

// --- A BroadcastChannel shared by every poller in the test: delivers to the other open channels of the same name. ---
type Listener = (e: { data: unknown }) => void;
class FakeChannel {
  static all = new Set<FakeChannel>();
  private listeners: Listener[] = [];
  private closed = false;
  constructor(readonly name: string) { FakeChannel.all.add(this); }
  addEventListener(type: string, l: Listener): void { if (type === 'message') this.listeners.push(l); }
  removeEventListener(_type: string, l: Listener): void { this.listeners = this.listeners.filter((x) => x !== l); }
  postMessage(data: unknown): void {
    if (this.closed) throw new DOMException('closed', 'InvalidStateError');
    for (const c of FakeChannel.all) {
      if (c === this || c.name !== this.name) continue;
      const copy: unknown = structuredClone(data);
      void Promise.resolve().then(() => { if (!c.closed) for (const l of c.listeners) l({ data: copy }); });
    }
  }
  close(): void { this.closed = true; FakeChannel.all.delete(this); }
}

const T0 = 1_000_000;
const HEAD = 'a'.repeat(40);
const digest = (n: number, head = HEAD): PollDigest => ({ headOid: head, updatedAt: `U${n}`, threads: [] });
const ok = (d: PollDigest): OpResult<'pollPr'> => ({ ok: true, data: d });
const limited = (retryAfterSec?: number): OpResult<'pollPr'> => ({
  ok: false, error: { code: 'rate_limited', message: 'x', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) },
});

let locks: FakeLocks;
const stops: Array<() => void> = [];

type Tab = {
  visible: boolean; idle: boolean; ticks: number; got: PollDigest[];
  answer: () => OpResult<'pollPr'> | Promise<OpResult<'pollPr'>>; stop: () => void;
};
function tab(o: Partial<SharedPollerOptions> = {}): Tab {
  const t: Tab = { visible: true, idle: false, ticks: 0, got: [], answer: () => ok(digest(t.ticks)), stop: () => {} };
  t.stop = startSharedPoller({
    key: 'k',
    isVisible: () => t.visible,
    isIdle: () => t.idle,
    tick: async () => { t.ticks++; return t.answer(); },
    onDigest: (d) => { t.got.push(d); },
    ...o,
  });
  stops.push(t.stop);
  return t;
}

async function settle(): Promise<void> { for (let i = 0; i < 20; i++) await Promise.resolve(); }
/** Moves the clock to `ms` after the test started (or stays put), running due timers and the promises they start. */
async function to(ms: number): Promise<void> {
  await settle();
  await vi.advanceTimersByTimeAsync(Math.max(0, T0 + ms - Date.now()));
  await settle();
}
function setVisible(t: Tab, v: boolean): void {
  t.visible = v;
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  window.localStorage.clear();
  locks = new FakeLocks();
  vi.stubGlobal('navigator', { locks });
  vi.stubGlobal('BroadcastChannel', FakeChannel);
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  FakeChannel.all.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('startSharedPoller', () => {
  test('only one tab ticks; followers receive broadcasts', async () => {
    const a = tab();
    const b = tab();
    await settle();
    await to(29_999);
    expect([a.ticks, b.ticks]).toEqual([0, 0]); // the first tick is one interval after start
    await to(30_000);
    expect([a.ticks, b.ticks]).toEqual([1, 0]);
    expect(a.got).toEqual([digest(1)]);
    expect(b.got).toEqual([digest(1)]);
    await to(60_000);
    expect([a.ticks, b.ticks]).toEqual([2, 0]);
    expect(b.got).toEqual([digest(1), digest(2)]);
  });

  test('stops after 600000ms idle and resumes on focus', async () => {
    const a = tab({ isIdle: undefined }); // the built-in activity check
    await settle();
    await to(599_999);
    expect(a.ticks).toBe(19); // 30 s, 60 s, … 570 s
    await to(600_001);
    const stoppedAt = a.ticks;
    await to(1_200_000);
    expect(a.ticks).toBe(stoppedAt);
    expect(locks.waiting).toBe(0); // an idle tab does not even wait for the lock

    window.dispatchEvent(new Event('focus'));
    await to(1_200_000);
    expect(a.ticks).toBe(stoppedAt + 1); // the last digest is long past: it ticks at once
    await to(1_230_000);
    expect(a.ticks).toBe(stoppedAt + 2);
  });

  test('activity keeps a tab active, and a key press after idle resumes it', async () => {
    const a = tab({ isIdle: undefined });
    await settle();
    await to(500_000);
    window.dispatchEvent(new Event('scroll'));
    await to(1_000_000);
    expect(a.ticks).toBe(33); // never idle: the scroll at 500 s moved the idle point to 1,100 s
    await to(1_200_000);
    const n = a.ticks;
    await to(1_500_000);
    expect(a.ticks).toBe(n);
    window.dispatchEvent(new Event('keydown'));
    await to(1_500_000);
    expect(a.ticks).toBe(n + 1);
  });

  test('poller backs off on rate_limited', async () => {
    const a = tab();
    await settle();
    a.answer = () => limited(90);
    await to(30_000);
    expect(a.ticks).toBe(1);
    a.answer = () => limited();
    await to(119_999);
    expect(a.ticks).toBe(1);
    await to(120_000); // retryAfterSec honored
    expect(a.ticks).toBe(2);
    // Without retryAfterSec the interval doubles: 60 s, 120 s, 240 s, then capped at 300 s.
    for (const [n, at] of [[3, 180_000], [4, 300_000], [5, 540_000], [6, 840_000], [7, 1_140_000]] as const) {
      await to(at - 1);
      expect(a.ticks).toBe(n - 1);
      await to(at);
      expect(a.ticks).toBe(n);
    }
    a.answer = () => ok(digest(a.ticks));
    await to(1_440_000);
    expect(a.ticks).toBe(8); // the success resets the interval
    await to(1_469_999);
    expect(a.ticks).toBe(8);
    await to(1_470_000);
    expect(a.ticks).toBe(9);
  });

  test('any other failure, or a tick that throws, also doubles the interval', async () => {
    const a = tab();
    await settle();
    a.answer = () => ({ ok: false, error: { code: 'upstream', message: 'x' } });
    await to(30_000);
    a.answer = () => { throw new Error('offline'); };
    await to(89_999);
    expect(a.ticks).toBe(1);
    await to(90_000);
    expect(a.ticks).toBe(2);
    await to(209_999);
    expect(a.ticks).toBe(2);
    await to(210_000);
    expect(a.ticks).toBe(3);
  });

  test('never more than one tick at a time', async () => {
    const a = tab();
    await settle();
    a.answer = () => new Promise(() => {});
    await to(600_000);
    expect(a.ticks).toBe(1);
  });

  test('never ticks while hidden or idle', async () => {
    const a = tab();
    a.visible = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    await to(90_000);
    expect(a.ticks).toBe(0);
    expect(locks.waiting).toBe(0);
    setVisible(a, true);
    await to(90_000);
    expect(a.ticks).toBe(1); // a visible tab whose next tick is due ticks at once

    a.idle = true;
    await to(300_000);
    expect(a.ticks).toBe(1); // the due tick found the tab idle and gave up leadership instead
    a.idle = false;
    window.dispatchEvent(new Event('pointerdown'));
    await to(300_000);
    expect(a.ticks).toBe(2);
  });

  test('leadership moves when the leader hides, and the new leader keeps to the last digest time', async () => {
    const a = tab();
    const b = tab();
    await settle();
    await to(30_000);
    await to(40_000);
    setVisible(a, false);
    await settle();
    await to(59_999);
    expect(b.ticks).toBe(0);
    await to(60_000); // lastDigestAt (30 s) + interval
    expect([a.ticks, b.ticks]).toEqual([1, 1]);
    expect(a.got).toEqual([digest(1)]); // hidden: B's digest is kept, not delivered
  });

  test('a new leader keeps to the wait another tab broadcast', async () => {
    const a = tab();
    const b = tab();
    await settle();
    a.answer = () => limited(120);
    await to(30_000);
    await to(40_000);
    setVisible(a, false);
    await settle();
    await to(149_999);
    expect(b.ticks).toBe(0);
    await to(150_000);
    expect(b.ticks).toBe(1);
  });

  test('a past wait cannot shorten a later cooldown, and a broadcast wait is capped at an hour', async () => {
    const a = tab();
    const other = new FakeChannel('rmd-poll:k');
    other.postMessage({ type: 'wait', until: T0 + 7_200_000 });
    await to(40_000);
    other.postMessage({ type: 'wait', until: T0 + 35_000 });
    other.close();
    await to(3_599_999);
    expect(a.ticks).toBe(0);
    await to(3_600_000);
    expect(a.ticks).toBe(1);
  });

  test('an older digest cannot move the next tick earlier and a future digest is clamped to now', async () => {
    const a = tab();
    const other = new FakeChannel('rmd-poll:k');
    await to(20_000);
    other.postMessage({ type: 'digest', digest: digest(1), at: T0 + 100_000 });
    other.postMessage({ type: 'digest', digest: digest(2), at: T0 + 10_000 });
    other.close();
    await to(49_999);
    expect(a.ticks).toBe(0);
    await to(50_000);
    expect(a.ticks).toBe(1);
  });

  test.each(['before', 'after'])('a follower started %s back-off reads the shared cooldown without broadcasts', async (when) => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const a = tab();
    const startBefore = when === 'before' ? tab() : null;
    a.answer = () => limited(120);
    await to(30_000);
    expect(window.localStorage.getItem('rmd-poll-wait:k')).toBe(String(T0 + 150_000));
    const b = startBefore ?? tab();
    a.stop();
    await to(149_999);
    expect(b.ticks).toBe(0);
    await to(150_000);
    expect(b.ticks).toBe(1);
  });

  test('a wait from GitHub is clamped to between the poll interval and an hour', async () => {
    const a = tab();
    a.answer = () => limited(1);
    await to(30_000);
    await to(59_999);
    expect(a.ticks).toBe(1);
    a.answer = () => limited(7200);
    await to(60_000);
    expect(a.ticks).toBe(2);
    expect(window.localStorage.getItem('rmd-poll-wait:k')).toBe(String(T0 + 3_660_000));
    await to(3_659_999);
    expect(a.ticks).toBe(2);
    await to(3_660_000);
    expect(a.ticks).toBe(3);
  });

  test('a leader that hides mid-tick keeps the lock until that tick ends, so two tabs never tick at once', async () => {
    const a = tab();
    const b = tab();
    await settle();
    let finish!: (r: OpResult<'pollPr'>) => void;
    a.answer = () => new Promise((resolve) => { finish = resolve; });
    await to(30_000);
    setVisible(a, false);
    await to(100_000);
    expect(b.ticks).toBe(0);
    finish(ok(digest(7)));
    await settle();
    expect(b.got).toEqual([digest(7)]);
    expect(a.got).toEqual([]); // hidden: kept for later
    await to(129_999);
    expect(b.ticks).toBe(0);
    await to(130_000); // the late digest's time + interval
    expect(b.ticks).toBe(1);
    setVisible(a, true);
    expect(a.got).toEqual([digest(1)]); // B's newer digest replaced A's own kept one
  });

  test('a hidden follower delivers only its latest digest when it becomes visible', async () => {
    const a = tab();
    const b = tab();
    await settle();
    setVisible(b, false);
    await to(60_000);
    expect(b.got).toEqual([]);
    setVisible(b, true);
    expect(b.got).toEqual([digest(2)]);
    setVisible(b, false);
    setVisible(b, true);
    expect(b.got).toEqual([digest(2)]); // delivered once
    expect(a.got).toEqual([digest(1), digest(2)]);
  });

  test('stop keeps the lock until the tick settles and drops its result', async () => {
    const a = tab();
    const b = tab();
    await settle();
    let finish!: (r: OpResult<'pollPr'>) => void;
    a.answer = () => new Promise((resolve) => { finish = resolve; });
    await to(30_000);
    a.stop();
    await to(100_000);
    expect(b.ticks).toBe(0);
    expect(locks.waiting).toBe(1);
    finish(ok(digest(9)));
    await settle();
    expect(a.got).toEqual([]);
    expect(b.got).toEqual([]); // nothing was broadcast
    await to(100_000);
    expect(b.ticks).toBe(1); // B took over at once: the next tick was already due
    expect(b.got).toEqual([digest(1)]);
    await to(300_000);
    expect(a.ticks).toBe(1);
  });

  test('stop while waiting for the lock withdraws the request', async () => {
    const a = tab();
    const b = tab();
    await settle();
    expect(locks.waiting).toBe(1);
    b.stop();
    await settle();
    expect(locks.waiting).toBe(0);
    setVisible(a, false);
    await to(300_000);
    expect([a.ticks, b.ticks]).toEqual([0, 0]);
  });

  test('malformed messages are ignored', async () => {
    const b = tab();
    await settle();
    const other = new FakeChannel('rmd-poll:k');
    const good = digest(5);
    const bad: unknown[] = [
      null, 'digest', 42, [],
      { type: 'digest' },
      { type: 'digest', digest: good },
      { type: 'digest', digest: good, at: 'now' },
      { type: 'digest', digest: good, at: Number.NaN },
      { type: 'digest', digest: good, at: 1, extra: true },
      { type: 'digest', digest: { ...good, headOid: 7 }, at: 1 },
      { type: 'digest', digest: { ...good, updatedAt: null }, at: 1 },
      { type: 'digest', digest: { ...good, threads: 'none' }, at: 1 },
      { type: 'digest', digest: { ...good, threads: [null] }, at: 1 },
      { type: 'digest', digest: { ...good, threads: [{ id: 'x' }] }, at: 1 },
      { type: 'digest', digest: { ...good, threads: new Array(1) }, at: 1 },
      { type: 'wait', until: 'later' },
      { type: 'wait', until: T0 + 500_000, extra: 1 },
      { type: 'other', until: T0 + 500_000 },
    ];
    for (const m of bad) other.postMessage(m);
    await settle();
    expect(b.got).toEqual([]);
    await to(30_000);
    expect(b.ticks).toBe(1); // no wait was taken from a malformed message
    other.postMessage({ type: 'digest', digest: good, at: Date.now() });
    await settle();
    expect(b.got).toEqual([digest(1), good]);
    other.close();
  });

  test('without navigator.locks a tab is its own leader', async () => {
    vi.stubGlobal('navigator', {});
    const a = tab();
    await settle();
    await to(30_000);
    expect(a.ticks).toBe(1);
    expect(a.got).toEqual([digest(1)]);
  });

  test('an asynchronous Web Lock failure falls back to polling for the life of the poller', async () => {
    const request = vi.fn(async () => { throw new DOMException('Locks unavailable', 'NotSupportedError'); });
    vi.stubGlobal('navigator', { locks: { request } });
    const a = tab();
    await to(30_000);
    expect(a.ticks).toBe(1);
    setVisible(a, false);
    await to(60_000);
    expect(a.ticks).toBe(1);
    setVisible(a, true);
    await to(60_000);
    expect(a.ticks).toBe(2);
    expect(request).toHaveBeenCalledTimes(1);
  });

  test('without BroadcastChannel it still polls, and sends nothing', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('BroadcastChannel', undefined);
    let a!: Tab;
    expect(() => { a = tab(); }).not.toThrow();
    await to(30_000);
    expect(a.got).toEqual([digest(1)]);
    expect(() => a.stop()).not.toThrow();
  });
});

const dt = (id: string, over: Partial<DigestThread> = {}): DigestThread => ({ id, isResolved: false, commentCount: 1, lastUpdated: 'T1', ...over });
const next = (threads: DigestThread[], o: Partial<PollDigest> = {}): PollDigest => ({ headOid: HEAD, updatedAt: 'U1', threads, ...o });

describe('digestChange', () => {
  const base: DigestBase = { updatedAt: 'U0', threads: [dt('a'), dt('b')] };

  test('equal digests change nothing', () => {
    expect(digestChange(base, next([dt('a'), dt('b')]), HEAD)).toEqual({ threads: false, headMoved: null });
  });

  test('a thread resolved', () => {
    expect(digestChange(base, next([dt('a', { isResolved: true }), dt('b')]), HEAD).threads).toBe(true);
  });

  test('a new comment', () => {
    expect(digestChange(base, next([dt('a'), dt('b', { commentCount: 2, lastUpdated: 'T2' })]), HEAD).threads).toBe(true);
  });

  test('an edited comment', () => {
    expect(digestChange(base, next([dt('a', { lastUpdated: 'T9' }), dt('b')]), HEAD).threads).toBe(true);
  });

  test('a thread added or removed below the cap', () => {
    expect(digestChange(base, next([dt('a'), dt('b'), dt('c')]), HEAD).threads).toBe(true);
    expect(digestChange(base, next([dt('a')]), HEAD).threads).toBe(true);
    expect(digestChange(base, next([dt('a'), dt('c')]), HEAD).threads).toBe(true);
  });

  test('at the cap, only updatedAt tells of threads past the first 100', () => {
    const hundred = Array.from({ length: 100 }, (_, i) => dt(`t${i}`));
    const atCap: DigestBase = { updatedAt: 'U1', threads: hundred };
    expect(digestChange(atCap, next(hundred), HEAD).threads).toBe(false);
    expect(digestChange(atCap, next(hundred, { updatedAt: 'U2' }), HEAD).threads).toBe(true);
    // The first digest establishes updatedAt, but its thread changes still count.
    const justLoaded: DigestBase = { updatedAt: null, threads: hundred };
    expect(digestChange(justLoaded, next(hundred), HEAD).threads).toBe(false);
    const resolved = [dt('t0', { isResolved: true }), ...hundred.slice(1)];
    expect(digestChange(justLoaded, next(resolved), HEAD).threads).toBe(true);
    // Below the cap, updatedAt alone (a new commit, a label) is not a thread change.
    expect(digestChange(base, next([dt('a'), dt('b')], { updatedAt: 'U7' }), HEAD).threads).toBe(false);
  });

  test('the head moved (compared without case)', () => {
    const moved = 'B'.repeat(40);
    expect(digestChange(base, next([dt('a'), dt('b')], { headOid: moved }), HEAD)).toEqual({ threads: false, headMoved: moved });
    expect(digestChange(base, next([dt('a'), dt('b')], { headOid: HEAD.toUpperCase() }), HEAD).headMoved).toBeNull();
  });
});

describe('threadDigest', () => {
  test('builds the baseline from loaded threads', () => {
    const comment = (updatedAt: string): Thread['comments'][number] => ({
      id: updatedAt, author: null, association: 'NONE', body: '', bodyHtml: '', createdAt: '', updatedAt, state: 'SUBMITTED', editor: null,
    });
    const t = (id: string, isResolved: boolean, comments: Thread['comments']) => ({ id, isResolved, comments });
    expect(threadDigest([t('a', true, [comment('T1'), comment('T2')]), t('b', false, [])])).toEqual([
      { id: 'a', isResolved: true, commentCount: 2, lastUpdated: 'T2' },
      { id: 'b', isResolved: false, commentCount: 0, lastUpdated: '' },
    ]);
  });

  test('R293: replies the read skipped count, so a long thread matches GitHub\'s total and is not read again on every poll', () => {
    const comment = (updatedAt: string): Thread['comments'][number] => ({
      id: updatedAt, author: null, association: 'NONE', body: '', bodyHtml: '', createdAt: '', updatedAt, state: 'SUBMITTED', editor: null,
    });
    const long = { id: 'a', isResolved: false, comments: Array.from({ length: 101 }, (_, i) => comment(`T${i}`)), skippedReplies: 29 };
    const base = threadDigest([long]);
    expect(base).toEqual([{ id: 'a', isResolved: false, commentCount: 130, lastUpdated: 'T100' }]);
    expect(digestChange({ updatedAt: null, threads: base }, next([dt('a', { commentCount: 130, lastUpdated: 'T100' })]), HEAD).threads).toBe(false);
  });
});
