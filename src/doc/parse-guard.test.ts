import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DRAW_BUDGET, EXTRAS_TIMEOUT_MS, fnv1a, LOAD_TIMEOUT_MS, MAX_ATTR_CHARS, MAX_DOC_DEPTH, type DocJson, type HighlightPlan } from './guard-protocol';
import { guardParse, MAX_DOC_BYTES, PARSE_TIMEOUT_MS, type GuardResult, type GuardWorker } from './parse-guard';
import { sourceInput } from './source-state';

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

const DOC: DocJson = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] };
const MAP = { coarse: false, blocks: [{ from: 0, to: 1, startLine: 1, endLine: 1, pmPos: 0, pmSize: 3 }] };
const PARSED = { type: 'parsed', ok: true, weight: 3, depth: 2, chars: 0, doc: DOC, map: MAP };
const PLAN: HighlightPlan = { classes: ['hljs-keyword'], blocks: [{ len: 5, ranges: [[0, 5, 0]] }, null] };
/** The Source answer for `text`: cleared, with the length and hash of exactly what the Source view will parse (R112). */
const source = (text: string, syntax = true) => {
  const info = sourceInput(text);
  return { type: 'source', syntax, length: info.text.length, hash: fnv1a(info.text) };
};
const answers = (text: string) => [source(text), { type: 'html', cleared: [true, false], weight: 4 }, { type: 'highlight', plan: PLAN, weight: 1 }];
/** The request the page posted for `text` (R121: with a random seed for the Source hash). */
const request = (text: string) => [{ text, seed: expect.any(Number) }];
/** A worker that does everything right, straight away: ready, parsed, then one answer per category (R104). */
const happy = (said?: unknown[]) => new FakeWorker((m, w) => {
  const text = (m as { text: string }).text;
  queueMicrotask(() => { w.say({ type: 'ready' }); w.say(PARSED); for (const a of said ?? answers(text)) w.say(a); });
});
const PLAIN = { highlight: null, html: null, sourceSyntax: false };

/** What the page uses from an answer: the text, the categories and the Source view's syntax. */
function summary(r: GuardResult | 'pending') {
  if (r === 'pending') return r;
  // R114: a file that cannot be drawn comes with its plain Source input; these tests look at the verdict.
  if (r.status !== 'ok') return { status: r.status };
  return { status: r.status, text: r.doc.text, highlight: r.doc.highlight, html: r.doc.html, sourceSyntax: r.source.syntax };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** Starts a guard and gives back its answer once it settles (or 'pending'). */
function start(text: string, w: FakeWorker | (() => GuardWorker), signal?: AbortSignal) {
  let result: GuardResult | 'pending' = 'pending';
  // seed 0: the Source hash these fake Workers answer with is the unkeyed one (worker-categories.test.ts covers the key)
  const p = guardParse(text, { createWorker: typeof w === 'function' ? w : () => w, signal, seed: 0 }).then((r) => { result = r; return r; });
  return { p, now: () => result };
}

describe('guardParse: limits', () => {
  test('the limits are the agreed ones', () => {
    expect(MAX_DOC_BYTES).toBe(1_048_576);
    expect(PARSE_TIMEOUT_MS).toBe(2000); // for an empty file; R122 adds 2 ms per KiB (worker-categories.test.ts)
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
    expect(w.posted).toEqual(request('a'.repeat(1_048_576)));
  });
});

describe('guardParse: the protocol (ready → parsed with the document → source, html, highlight)', () => {
  test('ok: the text is posted straight away; the answer carries the Worker\'s document, its source map and every category; the worker is terminated', async () => {
    const w = happy();
    const { p } = start('# hi\n', w);
    expect(w.posted).toEqual(request('# hi\n'));
    await vi.runAllTimersAsync();
    const r = await p;
    expect(summary(r)).toEqual({ status: 'ok', text: '# hi\n', highlight: PLAN, html: [true, false], sourceSyntax: true });
    if (r.status !== 'ok') throw new Error();
    expect(r.doc.doc).toEqual(DOC);
    expect(r.doc.map).toEqual(MAP);
    expect(r.doc.weight).toBe(3 + 4 + 1);
    expect(r.source.info.text).toBe('# hi\n');
    expect(w.terminated).toBe(true);
  });

  test('R104: it settles as soon as all three categories are in, without waiting for the timer', async () => {
    const w = new FakeWorker();
    const { now } = start('x', w);
    w.say({ type: 'ready' });
    w.say(PARSED);
    for (const a of answers('x')) { expect(now()).toBe('pending'); w.say(a); }
    await vi.advanceTimersByTimeAsync(0);
    expect(summary(now())).toEqual({ status: 'ok', text: 'x', highlight: PLAN, html: [true, false], sourceSyntax: true });
    expect(w.terminated).toBe(true);
  });

  test('R104: one slow category costs only itself: what arrived in 2 s is kept, the rest is the conservative default', async () => {
    const [src, html, hl] = answers('x');
    for (const [said, want] of [
      [[src], { highlight: null, html: null, sourceSyntax: true }],
      [[src, html], { highlight: null, html: [true, false], sourceSyntax: true }],
      [[html, hl], { highlight: PLAN, html: [true, false], sourceSyntax: false }],
      [[], PLAIN],
    ] as const) {
      const w = new FakeWorker();
      const { p, now } = start('x', w);
      w.say({ type: 'ready' });
      w.say(PARSED);
      for (const a of said) w.say(a);
      await vi.advanceTimersByTimeAsync(EXTRAS_TIMEOUT_MS - 1);
      expect(now()).toBe('pending');
      await vi.advanceTimersByTimeAsync(2);
      expect(summary(await p), JSON.stringify(said)).toEqual({ status: 'ok', text: 'x', ...want });
      expect(w.terminated).toBe(true);
    }
  });

  test('R104: a category whose answer is malformed takes its default; the others are kept; a repeat is ignored', async () => {
    const w = new FakeWorker();
    const { p } = start('x', w);
    w.say({ type: 'ready' });
    w.say(PARSED);
    w.say({ type: 'highlight', plan: { classes: ['x" onmouseover="alert(1)'], blocks: [] }, weight: 0 });
    w.say({ type: 'highlight', plan: PLAN, weight: 1 }); // a second answer for the same category changes nothing
    w.say({ type: 'html', cleared: [true, 'yes'], weight: 0 });
    w.say(source('x'));
    expect(summary(await p)).toEqual({ status: 'ok', text: 'x', highlight: null, html: null, sourceSyntax: true });
  });

  test('loading the worker does not count against the parse: ready after 14.9 s, parsed 1.9 s later → ok', async () => {
    const w = new FakeWorker();
    const { p, now } = start('x', w);
    await vi.advanceTimersByTimeAsync(14_900);
    w.say({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(1_900);
    expect(now()).toBe('pending');
    w.say(PARSED);
    for (const a of [{ type: 'highlight', plan: null, weight: 0 }, { type: 'html', cleared: null, weight: 0 }, source('x', false)]) w.say(a);
    expect(summary(await p)).toEqual({ status: 'ok', text: 'x', ...PLAIN });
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

  test('ci-lazy-e2e #0: a worker error before ready → script_failed (its script did not load: the app may have been updated), terminated', async () => {
    const w = new FakeWorker();
    const { p } = start('x', w);
    w.crash();
    expect(await p).toEqual({ status: 'script_failed' });
    expect(w.terminated).toBe(true);
  });

  test('a worker that cannot be created, or will not take the text, → load_failed', async () => {
    expect(await guardParse('x', { createWorker: () => { throw new Error('no workers'); } })).toEqual({ status: 'load_failed' });
    const refuses = new FakeWorker(() => { throw new Error('cannot clone'); });
    expect(await guardParse('x', { createWorker: () => refuses })).toEqual({ status: 'load_failed' });
    expect(refuses.terminated).toBe(true);
  });

  test('ready, then no parsed within 2 s (for a file of a few bytes; R122 adds 2 ms per KiB) → timeout, terminated', async () => {
    const w = new FakeWorker();
    const { p, now } = start('> x', w);
    w.say({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(now()).toBe('pending');
    await vi.advanceTimersByTimeAsync(2);
    expect(summary(await p)).toEqual({ status: 'timeout' });
    expect(w.terminated).toBe(true);
  });

  test('parsed with ok:false (the parser threw, or dropped content) → failed, terminated', async () => {
    const w = new FakeWorker();
    const { p } = start('x', w);
    w.say({ type: 'ready' });
    w.say({ type: 'parsed', ok: false });
    expect(summary(await p)).toEqual({ status: 'failed' });
    expect(w.terminated).toBe(true);
  });

  test('a worker error after ready (a crash while parsing) → failed', async () => {
    const w = new FakeWorker();
    const { p } = start('x', w);
    w.say({ type: 'ready' });
    w.crash();
    expect(summary(await p)).toEqual({ status: 'failed' });
    expect(w.terminated).toBe(true);
  });

  test('nothing within 2 s of parsed → the document still renders, with no highlighting, no previews and plain Source; terminated', async () => {
    const w = new FakeWorker();
    const { p, now } = start('x', w);
    w.say({ type: 'ready' });
    w.say(PARSED);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(now()).toBe('pending');
    expect(w.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(summary(await p)).toEqual({ status: 'ok', text: 'x', ...PLAIN });
    expect(w.terminated).toBe(true);
  });

  test('a crash after parsed → the document still renders, plain (defaults for whatever had not arrived)', async () => {
    const w = new FakeWorker();
    const { p } = start('x', w);
    w.say({ type: 'ready' });
    w.say(PARSED);
    w.crash();
    expect(summary(await p)).toEqual({ status: 'ok', text: 'x', ...PLAIN });
    expect(w.terminated).toBe(true);
  });

  test('messages out of turn, of the wrong shape, or unknown are ignored (the timers decide)', async () => {
    const w = new FakeWorker();
    const { p, now } = start('x', w);
    for (const junk of [null, 'ready', 42, [], {}, PARSED, source('x'), { type: 'READY' }, { type: 'ready ' }]) w.say(junk);
    expect(now()).toBe('pending');
    w.say({ type: 'ready' });
    for (const junk of [{ type: 'parsed', ok: 'yes' }, { type: 'parsed' }, { type: 'ready' }, { type: 'highlight', plan: null }, { type: 'extras', highlight: null, sourceSyntax: true }]) w.say(junk);
    // a second "ready" must not restart the parse timer
    await vi.advanceTimersByTimeAsync(2_001);
    expect(summary(await p)).toEqual({ status: 'timeout' });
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
    for (const said of bad) {
      const w = happy(said);
      const { p } = start('x', w);
      await vi.advanceTimersByTimeAsync(EXTRAS_TIMEOUT_MS + 1);
      expect(summary(await p), JSON.stringify(said)).toEqual({ status: 'ok', text: 'x', ...PLAIN });
    }
  });

  test('late answers after the guard has settled change nothing and throw nothing', async () => {
    const w = new FakeWorker();
    const { p } = start('x', w);
    await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS + 1);
    expect(await p).toEqual({ status: 'load_failed' });
    expect(() => { w.onmessage?.({ data: { type: 'ready' } }); w.onmessage?.({ data: PARSED }); w.onerror?.({}); }).not.toThrow();
    expect(await p).toEqual({ status: 'load_failed' });
  });
});

describe('R111: the drawn-element budget and depth decide too_complex', () => {
  const after = async (parsed: unknown) => {
    const w = new FakeWorker();
    const r = start('x', w);
    w.say({ type: 'ready' });
    w.say(parsed);
    await vi.advanceTimersByTimeAsync(EXTRAS_TIMEOUT_MS + 1);
    return { r: await r.p, w };
  };

  test('more than 50,000 drawn elements, or deeper than the cap → too_complex, terminated; exactly at either goes on', async () => {
    for (const over of [{ weight: DRAW_BUDGET + 1, depth: 2 }, { weight: 3, depth: MAX_DOC_DEPTH + 1 }]) {
      const { r, w } = await after({ type: 'parsed', ok: true, chars: 0, doc: null, map: null, ...over });
      expect(summary(r), JSON.stringify(over)).toEqual({ status: 'too_complex' });
      expect('source' in r && r.source.syntax).toBe(false); // R114: the file is still readable as plain text
      expect(w.terminated).toBe(true);
    }
    expect((await after({ ...PARSED, weight: DRAW_BUDGET, depth: MAX_DOC_DEPTH })).r.status).toBe('ok');
  });

  // F-52 (R270): the draw budget is a limit on length, so a file refused for it alone is said to be too long.
  test('F-52: a refusal for the draw budget alone says long; one for depth or attribute text, with or without it, does not', async () => {
    const long = (r: GuardResult) => (r.status === 'too_complex' ? r.long : 'not refused');
    expect(long((await after({ ...PARSED, weight: DRAW_BUDGET + 1 })).r)).toBe(true);
    expect(long((await after({ ...PARSED, depth: MAX_DOC_DEPTH + 1 })).r)).toBe(false);
    expect(long((await after({ ...PARSED, weight: DRAW_BUDGET + 1, depth: MAX_DOC_DEPTH + 1 })).r)).toBe(false);
    expect(long((await after({ ...PARSED, weight: DRAW_BUDGET + 1, chars: MAX_ATTR_CHARS + 1 })).r)).toBe(false);
  });

  test('a parsed without a usable weight or depth is ignored (the parse timer decides)', async () => {
    for (const junk of [{ weight: -1 }, { weight: 1.5 }, { weight: '3' }, { depth: undefined }]) {
      expect(summary((await after({ ...PARSED, ...junk })).r), JSON.stringify(junk)).toEqual({ status: 'timeout' });
    }
  });
});

describe('R109: the Worker\'s document is shape-checked before anything uses it', () => {
  const withDoc = async (doc: unknown, map: unknown = MAP) => {
    const r = start('x', new FakeWorker((_m, fw) => queueMicrotask(() => { fw.say({ type: 'ready' }); fw.say({ ...PARSED, doc, map }); for (const a of answers('x')) fw.say(a); })));
    await vi.advanceTimersByTimeAsync(EXTRAS_TIMEOUT_MS + 1);
    return r.p;
  };

  test('a well-formed document is passed on as sent', async () => {
    const r = await withDoc(DOC);
    expect(r.status).toBe('ok');
  });

  test.each([
    ['no document', null],
    ['a document that is not one', 'doc'],
    ['an attribute holding an object', { type: 'doc', content: [{ type: 'heading', attrs: { level: { valueOf: 1 } } }] }],
    ['content that is not a list', { type: 'doc', content: { 0: { type: 'paragraph' } } }],
    ['a node without a type', { type: 'doc', content: [{ text: 'x' }] }],
    ['a mark without a type', { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{}] }] }] }],
    ['text that is not a string', { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 1 }] }] }],
    ['an unexpected key', { type: 'doc', content: [], __proto__x: 1 }],
    ['more nodes than the budget', { type: 'doc', content: Array.from({ length: DRAW_BUDGET + 1 }, () => ({ type: 'hr' })) }],
    ['deeper than the cap', (() => { let n: DocJson = { type: 'text', text: 'x' }; for (let i = 0; i < MAX_DOC_DEPTH + 1; i++) n = { type: 'blockquote', content: [n] }; return { type: 'doc', content: [n] }; })()],
  ])('%s → failed', async (_what, doc) => {
    expect(summary(await withDoc(doc))).toEqual({ status: 'failed' });
  });

  test('a malformed source map → failed', async () => {
    for (const map of [null, { coarse: 'no', blocks: [] }, { coarse: false, blocks: [{ from: 0 }] }, { coarse: false, blocks: [{ ...MAP.blocks[0], children: 'x' }] }]) {
      expect(summary(await withDoc(DOC, map)), JSON.stringify(map)).toEqual({ status: 'failed' });
    }
  });

  test('quoteRuns that reach past the text are dropped, and the document still renders; runs inside it are kept', async () => {
    const text = 'abcdef';
    const settled = async (quoteRuns: unknown) => {
      const r = start(text, new FakeWorker((_m, fw) => queueMicrotask(() => { fw.say({ type: 'ready' }); fw.say({ ...PARSED, map: { ...MAP, quoteRuns } }); for (const a of answers(text)) fw.say(a); })));
      await vi.advanceTimersByTimeAsync(EXTRAS_TIMEOUT_MS + 1);
      return r.p;
    };
    const inside = [{ pos: 0, from: 1, length: 2 }, { pos: 2, from: 4, length: 2 }];
    const kept = await settled(inside);
    expect(kept.status === 'ok' && kept.doc.map.quoteRuns).toEqual(inside);
    // the runs are sorted by pos, not by from: the one that overruns is not the last one by `from`
    const past = await settled([{ pos: 0, from: 5, length: 3 }, { pos: 3, from: 0, length: 1 }]);
    expect(past.status).toBe('ok');
    if (past.status === 'ok') {
      expect(past.doc.map.quoteRuns).toBeUndefined();
      expect(past.doc.map.blocks).toEqual(MAP.blocks);
    }
  });
});

describe('R112: the Source view gets syntax only for exactly the text the Worker cleared', () => {
  const syntaxFor = async (text: string, said: unknown) => {
    const w = new FakeWorker();
    const r = start(text, w);
    w.say({ type: 'ready' });
    w.say(PARSED);
    w.say(said);
    await vi.advanceTimersByTimeAsync(EXTRAS_TIMEOUT_MS + 1);
    const got = await r.p;
    return got.status === 'ok' ? got.source.syntax : null;
  };

  test('a matching length and hash → syntax; any difference → plain', async () => {
    const text = '# hi\n';
    expect(await syntaxFor(text, source(text))).toBe(true);
    expect(await syntaxFor(text, { ...source(text), length: 4 })).toBe(false);
    expect(await syntaxFor(text, { ...source(text), hash: (source(text).hash + 1) >>> 0 })).toBe(false);
    expect(await syntaxFor(text, source(text, false))).toBe(false);
  });

  test('source #0: two byte-order marks: the page\'s text keeps the second one, and the Worker must have cleared that', async () => {
    const text = '﻿﻿```\n' + '[]('.repeat(10) + '\n';
    expect(sourceInput(text).text.startsWith('﻿```')).toBe(true);
    // a Worker that cleared the text with both marks removed does not match the page's text
    const both = '```\n' + '[]('.repeat(10) + '\n';
    expect(await syntaxFor(text, { type: 'source', syntax: true, length: both.length, hash: fnv1a(both) })).toBe(false);
    expect(await syntaxFor(text, source(text))).toBe(true);
  });

  test('fnv1a is FNV-1a 32 over UTF-16 code units', () => {
    expect(fnv1a('')).toBe(0x811c9dc5);
    expect(fnv1a('a')).toBe(0xe40c292c);
    expect(fnv1a('foobar')).toBe(0xbf9cf968);
  });
});

describe('R112: leaving a file stops its Worker', () => {
  test('aborting terminates the Worker at once and answers aborted', async () => {
    const w = new FakeWorker();
    const ac = new AbortController();
    const { p } = start('x', w, ac.signal);
    w.say({ type: 'ready' });
    ac.abort();
    expect(await p).toEqual({ status: 'aborted' });
    expect(w.terminated).toBe(true);
  });

  test('an already-aborted signal starts no Worker', async () => {
    const create = vi.fn();
    const ac = new AbortController();
    ac.abort();
    expect(await guardParse('x', { createWorker: create, signal: ac.signal })).toEqual({ status: 'aborted' });
    expect(create).not.toHaveBeenCalled();
  });
});
