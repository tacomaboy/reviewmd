import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { EXTRAS_TIMEOUT_MS, LOAD_TIMEOUT_MS, NODE_BUDGET, type HighlightPlan } from './guard-protocol';
import { guardParse, MAX_DOC_BYTES, PARSE_TIMEOUT_MS, type GuardResult, type GuardWorker } from './parse-guard';

// A stand-in for the module Worker: the test decides what it says, and when.
class FakeWorker implements GuardWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  terminated = false;
  posted: unknown[] = [];
  constructor(private onPost: (msg: unknown, w: FakeWorker) => void = () => {}) {}
  postMessage(msg: unknown) { this.posted.push(msg); this.onPost(msg, this); }
  terminate() { this.terminated = true; }
  /** What a real Worker does: nothing reaches the page once it is terminated. */
  say(data: unknown) { if (!this.terminated) this.onmessage?.({ data }); }
  crash() { if (!this.terminated) this.onerror?.({}); }
}

const PLAN: HighlightPlan = { classes: ['hljs-keyword'], blocks: [{ len: 5, ranges: [[0, 5, 0]] }, null] };
const ANSWERS = [{ type: 'highlight', plan: PLAN }, { type: 'html', cleared: [true, false] }, { type: 'source', syntax: true }];
/** A worker that does everything right, straight away: ready, parsed, then one answer per category (R104). */
const happy = (answers: unknown[] = ANSWERS) => new FakeWorker((_m, w) => {
  queueMicrotask(() => { w.say({ type: 'ready' }); w.say({ type: 'parsed', ok: true, nodes: 3 }); for (const a of answers) w.say(a); });
});
const PLAIN = { highlight: null, html: null, sourceSyntax: false };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** Starts a guard and gives back its answer once it settles (or 'pending'). */
function start(text: string, w: FakeWorker | (() => GuardWorker)) {
  let result: GuardResult | 'pending' = 'pending';
  const p = guardParse(text, { createWorker: typeof w === 'function' ? w : () => w }).then((r) => { result = r; return r; });
  return { p, now: () => result };
}

describe('guardParse: limits', () => {
  test('the limits are the agreed ones', () => {
    expect(MAX_DOC_BYTES).toBe(1_048_576);
    expect(PARSE_TIMEOUT_MS).toBe(2000);
    expect(LOAD_TIMEOUT_MS).toBe(15_000);
    expect(EXTRAS_TIMEOUT_MS).toBe(2000);
  });

  test('1048577 bytes → too_large, and no worker is started', async () => {
    const create = vi.fn();
    expect(await guardParse('a'.repeat(1_048_577), { createWorker: create })).toEqual({ status: 'too_large' });
    expect(create).not.toHaveBeenCalled();
  });

  test('size is counted in bytes, not characters', async () => {
    const create = vi.fn();
    expect(await guardParse('€'.repeat(349_526), { createWorker: create })).toEqual({ status: 'too_large' });
    expect(create).not.toHaveBeenCalled();
  });

  test('exactly 1048576 bytes is parsed', async () => {
    const w = happy();
    const { p } = start('a'.repeat(1_048_576), w);
    await vi.runAllTimersAsync();
    expect((await p).status).toBe('ok');
    expect(w.posted).toEqual([{ text: 'a'.repeat(1_048_576) }]);
  });
});

describe('guardParse: the protocol (ready → parsed → highlight, html, source)', () => {
  test('ok: the text is posted straight away (queued until the worker is ready); the answer carries the text and every category; the worker is terminated', async () => {
    const w = happy();
    const { p } = start('# hi\n', w);
    expect(w.posted).toEqual([{ text: '# hi\n' }]);
    await vi.runAllTimersAsync();
    const r = await p;
    expect(r).toEqual({ status: 'ok', doc: '# hi\n', highlight: PLAN, html: [true, false], sourceSyntax: true });
    expect(w.terminated).toBe(true);
  });

  test('R104: it settles as soon as all three categories are in, without waiting for the timer', async () => {
    const w = new FakeWorker();
    const { now } = start('x', w);
    w.say({ type: 'ready' });
    w.say({ type: 'parsed', ok: true, nodes: 3 });
    for (const a of ANSWERS) { expect(now()).toBe('pending'); w.say(a); }
    await vi.advanceTimersByTimeAsync(0);
    expect(now()).toEqual({ status: 'ok', doc: 'x', highlight: PLAN, html: [true, false], sourceSyntax: true });
    expect(w.terminated).toBe(true);
  });

  test('R104: one slow category costs only itself: what arrived in 2 s is kept, the rest is the conservative default', async () => {
    for (const [said, want] of [
      [[ANSWERS[0]], { highlight: PLAN, html: null, sourceSyntax: false }],
      [[ANSWERS[0], ANSWERS[1]], { highlight: PLAN, html: [true, false], sourceSyntax: false }],
      [[ANSWERS[1], ANSWERS[2]], { highlight: null, html: [true, false], sourceSyntax: true }],
      [[], PLAIN],
    ] as const) {
      const w = new FakeWorker();
      const { p, now } = start('x', w);
      w.say({ type: 'ready' });
      w.say({ type: 'parsed', ok: true, nodes: 3 });
      for (const a of said) w.say(a);
      await vi.advanceTimersByTimeAsync(EXTRAS_TIMEOUT_MS - 1);
      expect(now()).toBe('pending');
      await vi.advanceTimersByTimeAsync(2);
      expect(await p, JSON.stringify(said)).toEqual({ status: 'ok', doc: 'x', ...want });
      expect(w.terminated).toBe(true);
    }
  });

  test('R104: a category whose answer is malformed takes its default; the others are kept; a repeat is ignored', async () => {
    const w = new FakeWorker();
    const { p } = start('x', w);
    w.say({ type: 'ready' });
    w.say({ type: 'parsed', ok: true, nodes: 3 });
    w.say({ type: 'highlight', plan: { classes: ['x" onmouseover="alert(1)'], blocks: [] } });
    w.say({ type: 'highlight', plan: PLAN }); // a second answer for the same category changes nothing
    w.say({ type: 'html', cleared: [true, 'yes'] });
    w.say({ type: 'source', syntax: true });
    expect(await p).toEqual({ status: 'ok', doc: 'x', highlight: null, html: null, sourceSyntax: true });
  });

  test('loading the worker does not count against the parse: ready after 14.9 s, parsed 1.9 s later → ok', async () => {
    const w = new FakeWorker();
    const { p, now } = start('x', w);
    await vi.advanceTimersByTimeAsync(14_900);
    w.say({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(1_900);
    expect(now()).toBe('pending');
    w.say({ type: 'parsed', ok: true, nodes: 3 });
    for (const a of [{ type: 'highlight', plan: null }, { type: 'html', cleared: null }, { type: 'source', syntax: false }]) w.say(a);
    expect(await p).toEqual({ status: 'ok', doc: 'x', ...PLAIN });
  });

  test('no ready within 15 s → load_failed, worker terminated', async () => {
    const w = new FakeWorker();
    const { p, now } = start('x', w);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(now()).toBe('pending');
    expect(w.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(await p).toEqual({ status: 'load_failed' });
    expect(w.terminated).toBe(true);
  });

  test('a worker error before ready → load_failed (the worker script did not load or start), terminated', async () => {
    const w = new FakeWorker();
    const { p } = start('x', w);
    w.crash();
    expect(await p).toEqual({ status: 'load_failed' });
    expect(w.terminated).toBe(true);
  });

  test('a worker that cannot be created, or will not take the text, → load_failed', async () => {
    expect(await guardParse('x', { createWorker: () => { throw new Error('no workers'); } })).toEqual({ status: 'load_failed' });
    const refuses = new FakeWorker(() => { throw new Error('cannot clone'); });
    expect(await guardParse('x', { createWorker: () => refuses })).toEqual({ status: 'load_failed' });
    expect(refuses.terminated).toBe(true);
  });

  test('ready, then no parsed within 2 s → timeout, terminated', async () => {
    const w = new FakeWorker();
    const { p, now } = start('>'.repeat(100_000) + ' x', w);
    w.say({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(now()).toBe('pending');
    await vi.advanceTimersByTimeAsync(2);
    expect(await p).toEqual({ status: 'timeout' });
    expect(w.terminated).toBe(true);
  });

  test('parsed with ok:false (the parser threw, or dropped content) → failed, terminated', async () => {
    const w = new FakeWorker();
    const { p } = start('x', w);
    w.say({ type: 'ready' });
    w.say({ type: 'parsed', ok: false, nodes: 0 });
    expect(await p).toEqual({ status: 'failed' });
    expect(w.terminated).toBe(true);
  });

  test('a worker error after ready (a crash while parsing) → failed', async () => {
    const w = new FakeWorker();
    const { p } = start('x', w);
    w.say({ type: 'ready' });
    w.crash();
    expect(await p).toEqual({ status: 'failed' });
    expect(w.terminated).toBe(true);
  });

  test('nothing within 2 s of parsed → the document still renders, with no highlighting, no previews and plain Source; terminated', async () => {
    const w = new FakeWorker();
    const { p, now } = start('x', w);
    w.say({ type: 'ready' });
    w.say({ type: 'parsed', ok: true, nodes: 3 });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(now()).toBe('pending');
    expect(w.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(await p).toEqual({ status: 'ok', doc: 'x', ...PLAIN });
    expect(w.terminated).toBe(true);
  });

  test('a crash after parsed → the document still renders, plain (defaults for whatever had not arrived)', async () => {
    const w = new FakeWorker();
    const { p } = start('x', w);
    w.say({ type: 'ready' });
    w.say({ type: 'parsed', ok: true, nodes: 3 });
    w.crash();
    expect(await p).toEqual({ status: 'ok', doc: 'x', ...PLAIN });
    expect(w.terminated).toBe(true);
  });

  test('messages out of turn, of the wrong shape, or unknown are ignored (the timers decide)', async () => {
    const w = new FakeWorker();
    const { p, now } = start('x', w);
    for (const junk of [null, 'ready', 42, [], {}, { type: 'parsed', ok: true, nodes: 3 }, { type: 'source', syntax: true }, { type: 'READY' }, { type: 'ready ' }]) w.say(junk);
    expect(now()).toBe('pending');
    w.say({ type: 'ready' });
    for (const junk of [{ type: 'parsed', ok: 'yes' }, { type: 'parsed' }, { type: 'ready' }, { type: 'highlight', plan: null }, { type: 'extras', highlight: null, sourceSyntax: true }]) w.say(junk);
    // a second "ready" must not restart the parse timer
    await vi.advanceTimersByTimeAsync(2_001);
    expect(await p).toEqual({ status: 'timeout' });
  });

  test('malformed answers never reach the page: a bad plan, bad previews or a non-boolean verdict is the default', async () => {
    const bad: unknown[][] = [
      [{ type: 'highlight', plan: 'x' }, { type: 'html', cleared: 'x' }, { type: 'source', syntax: 'yes' }],
      [{ type: 'highlight', plan: { classes: ['x" onmouseover="alert(1)'], blocks: [] } }, { type: 'html', cleared: [1] }, { type: 'source' }],
      [{ type: 'highlight', plan: { classes: ['hljs-keyword'], blocks: [{ len: 3, ranges: [[2, 1, 0]] }] } }, { type: 'html', cleared: {} }, { type: 'source', syntax: 1 }],
      [{ type: 'highlight', plan: { classes: ['hljs-keyword'], blocks: [{ len: 3, ranges: [[0, 4, 0]] }] } }],
      [{ type: 'highlight', plan: { classes: ['hljs-keyword'], blocks: [{ len: 3, ranges: [[0, 2, 1]] }] } }],
      [{ type: 'highlight', plan: { classes: ['hljs-keyword'], blocks: [{ len: 3, ranges: [[0, 2, 0], [1, 3, 0]] }] } }],
      [{ type: 'highlight', plan: { classes: ['hljs-a'], blocks: [{ len: 20_001, ranges: [[0, 1, 0]] }] } }],
    ];
    for (const answers of bad) {
      const w = happy(answers);
      const { p } = start('x', w);
      await vi.advanceTimersByTimeAsync(EXTRAS_TIMEOUT_MS + 1);
      expect(await p, JSON.stringify(answers)).toEqual({ status: 'ok', doc: 'x', ...PLAIN });
    }
  });

  test('R102: more than 60,000 drawn nodes → too_complex, terminated; exactly 60,000 goes on; a parsed without a count is ignored', async () => {
    const over = new FakeWorker();
    const a = start('x', over);
    over.say({ type: 'ready' });
    over.say({ type: 'parsed', ok: true, nodes: NODE_BUDGET + 1 });
    expect(await a.p).toEqual({ status: 'too_complex' });
    expect(over.terminated).toBe(true);
    const at = new FakeWorker();
    const b = start('x', at);
    at.say({ type: 'ready' });
    at.say({ type: 'parsed', ok: true, nodes: NODE_BUDGET });
    await vi.advanceTimersByTimeAsync(EXTRAS_TIMEOUT_MS + 1);
    expect((await b.p).status).toBe('ok');
    const bare = new FakeWorker();
    const c = start('x', bare);
    bare.say({ type: 'ready' });
    for (const junk of [{ type: 'parsed', ok: true }, { type: 'parsed', ok: true, nodes: -1 }, { type: 'parsed', ok: true, nodes: 1.5 }, { type: 'parsed', ok: true, nodes: '3' }]) bare.say(junk);
    await vi.advanceTimersByTimeAsync(2_001);
    expect(await c.p).toEqual({ status: 'timeout' });
  });

  test('late answers after the guard has settled change nothing and throw nothing', async () => {
    const w = new FakeWorker();
    const { p } = start('x', w);
    await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS + 1);
    expect(await p).toEqual({ status: 'load_failed' });
    expect(() => { w.onmessage?.({ data: { type: 'ready' } }); w.onmessage?.({ data: { type: 'parsed', ok: true, nodes: 3 } }); w.onerror?.({}); }).not.toThrow();
    expect(await p).toEqual({ status: 'load_failed' });
  });
});
