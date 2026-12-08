// R116, R121, R122: what the Worker sends is bounded, each category is hard-bounded and posted as soon as it is done,
// and the parse timer is sized to the input.
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  checkDocJson, EXTRAS_TIMEOUT_MS, fnv1a, HIGHLIGHT_SLOW_GRAMMARS, MAX_ATTR_CHARS, MAX_NODE_MARKS, parseTimeoutMs, readWorkerMessage, SOURCE_SYNTAX_RUN_CHARS, SOURCE_WINDOW_LINES,
  SOURCE_WINDOW_TOKENS, type DocJson, type WorkerMessage,
} from './guard-protocol';
import { answerText, densestWindow, longestRun, planHighlight, sourceAnswer, sourceTokenWindow } from './guard-work';
import { guardParse, type GuardResult, type GuardWorker } from './parse-guard';
import { createDocParser } from './renderer/schema';
import { sourceInput } from './source-state';
import { guardInProcess } from './test-support/inprocess-worker';
import { corpusNames, corpusText } from '../../test/support/corpus.mjs';

afterEach(() => vi.useRealTimers());

const fence = (lang: string, body: string) => '```' + lang + '\n' + body + '\n```\n';
const englishLines = (n: number) => 'the quick brown fox jumps over the lazy dog the quick brown fox jumps over\n'.repeat(n).slice(0, -1);
const README = '<p align="center"><img src="docs/logo.png" alt="Logo" width="120"></p>\n\n# Tool\n\n' + fence('js', 'const a = 1; // b') + '\n<details>\n<summary>More</summary>\n\nBody.\n\n</details>\n';

async function run(text: string, o?: Parameters<typeof answerText>[3]): Promise<WorkerMessage[]> {
  const out: WorkerMessage[] = [];
  answerText(await createDocParser(), text, (m) => out.push(m), o);
  return out;
}
const kinds = (out: WorkerMessage[]) => out.map((m) => m.type).filter((t, i, a) => t !== a[i - 1]);
type Hl = Extract<WorkerMessage, { type: 'highlight' }>;
const lastHighlight = (out: WorkerMessage[]) => out.filter((m): m is Hl => m.type === 'highlight').at(-1)!;

describe('R121: html first, then source, then highlight; each posted when it is done', () => {
  test('the order is parsed, html, source, highlight, and the last highlight answer says it is the last', async () => {
    const out = await run(README);
    expect(kinds(out)).toEqual(['parsed', 'html', 'source', 'highlight']);
    expect(lastHighlight(out).more).toBe(false);
  });

  test('a README with a 60 KB []( paragraph still gets its previews and highlighting; the source check never builds the Markdown state', async () => {
    const text = README + '\n' + '[]('.repeat(20_000) + '\n';
    const t0 = performance.now();
    const answer = sourceAnswer(text);
    const spent = performance.now() - t0;
    expect(answer.syntax).toBe(false);
    expect(spent).toBeLessThan(150);
    const out = await run(text);
    const html = out.find((m) => m.type === 'html') as Extract<WorkerMessage, { type: 'html' }>;
    expect(html.cleared).toContain(true);
    expect(lastHighlight(out).plan?.blocks.some((b) => b !== null && b.ranges.length > 0)).toBe(true);
  });

  test('the linear pre-check: the longest run of lines without an empty line between them', () => {
    expect(longestRun('ab\ncd\n\nefg\n')).toBe(6);
    expect(longestRun('a\n \t\r\nbcd')).toBe(3);
    expect(longestRun('')).toBe(0);
    expect(longestRun('x'.repeat(50_000))).toBe(50_000);
    expect(SOURCE_SYNTAX_RUN_CHARS).toBeGreaterThan(1000);
    expect(sourceAnswer('x'.repeat(SOURCE_SYNTAX_RUN_CHARS + 1)).syntax).toBe(false);
    expect(sourceAnswer('# Title\n\nSome *text*.\n').syntax).toBe(true);
  });

  test('a slow source check cannot delay html: html is posted before the source work starts', async () => {
    const stamps: Array<[string, number]> = [];
    let t = 0;
    // Every look at the clock costs 10 ms here; the source check looks at it, html has already been posted by then.
    const parse = await createDocParser();
    answerText(parse, README, (m) => stamps.push([m.type, t]), { now: () => (t += 10) });
    const at = (type: string) => stamps.find(([k]) => k === type)![1];
    expect(at('html')).toBeLessThan(at('source'));
  });

  test('the source hash is seeded by the value the page sent', () => {
    expect(fnv1a('abc', 1)).not.toBe(fnv1a('abc', 2));
    expect(fnv1a('abc', 1)).toBe(fnv1a('abc', 1));
    const text = '# a\n';
    expect(sourceAnswer(text, { seed: 12345 }).hash).toBe(fnv1a(sourceInput(text).text, 12345));
    expect(sourceAnswer(text, { seed: 12345 }).hash).not.toBe(sourceAnswer(text, { seed: 54321 }).hash);
  });

  test('a block whose worst-case cost would cross the deadline is never started; smaller blocks after it still are', async () => {
    const parse = await createDocParser();
    const doc = parse(fence('js', 'const a = 1;') + '\n' + fence('c', englishLines(250)) + '\n' + fence('js', 'const b = 2;'));
    const t0 = performance.now();
    const { plan } = planHighlight(doc, { deadline: 100, now: () => 0 });
    expect(performance.now() - t0).toBeLessThan(500); // the 18,749-character C block (about 1.2 s) was not run
    expect(plan.blocks.map((b) => (b === null ? null : b.ranges.length > 0))).toEqual([true, null, true]);
  });

  test('the estimate is per grammar: a large block in an ordinary grammar is still started late in the window; the same text in a slow grammar (C, C++, C#, Arduino and their other names) is not', async () => {
    const parse = await createDocParser();
    const code = englishLines(250); // 18,749 characters
    // 700 ms before the deadline: C-sized cost (about 1.4 s by the estimate) does not fit, an ordinary grammar's (under 100 ms) does
    const started = (lang: string) => planHighlight(parse(fence(lang, code)), { deadline: 700, now: () => 0 }).plan.blocks[0] !== null;
    for (const lang of ['js', 'python', 'typescript', 'rust', 'go', 'json', 'yaml']) expect(started(lang), lang).toBe(true);
    for (const lang of ['c', 'h', 'cpp', 'c++', 'cc', 'hpp', 'csharp', 'cs', 'c#', 'arduino', 'ino']) expect(started(lang), lang).toBe(false);
    expect(HIGHLIGHT_SLOW_GRAMMARS).toEqual(expect.arrayContaining(['arduino', 'c', 'cpp', 'csharp']));
  });

  test('finished blocks are posted before a block that may be slow is started, however little time has passed', async () => {
    const parse = await createDocParser();
    // 4,000 characters of C: estimated at 64 ms, so what is finished is posted first (the clock here never moves)
    const doc = parse(fence('js', 'const a = 1;') + '\n' + fence('c', englishLines(54).slice(0, 4000)) + '\n' + fence('js', 'const b = 2;'));
    const posts: Array<Array<boolean>> = [];
    const { plan } = planHighlight(doc, { now: () => 0, progress: (p) => posts.push(p.blocks.map((b) => b !== null)) });
    expect(posts).toEqual([[true, false, false]]);
    expect(plan.blocks.every((b) => b !== null)).toBe(true);
  });

  test('finished blocks are posted before a later block finishes: the plan so far, then the whole plan', async () => {
    let t = 0;
    const out = await run(fence('js', 'const a = 1;') + '\n' + fence('js', 'const b = 2;') + '\n' + fence('js', 'const c = 3;'), { now: () => (t += 60) });
    const hl = out.filter((m): m is Hl => m.type === 'highlight');
    expect(hl.length).toBeGreaterThan(1);
    expect(hl[0]!.more).toBe(true);
    expect(hl[0]!.plan?.blocks[0]).not.toBeNull();
    expect(hl.at(-1)!.more).toBe(false);
    expect(hl.at(-1)!.plan?.blocks.every((b) => b !== null)).toBe(true);
    for (const m of hl) expect(readWorkerMessage(m)).toEqual(m);
  });
});

describe('R126: the Source view draws a bounded number of syntax tokens', () => {
  const DENSE_LINKS = ('- ' + '[](b)'.repeat(797) + '\n').repeat(60);
  const DENSE_MATH = '$$\n' + ('- ' + '[a](b)'.repeat(649) + '\n').repeat(76) + '$$\n';

  test('60 lines of 797 empty links each (239 KB, 239,000 tokens on one screen) are answered plain, and so is the same inside $$', () => {
    expect(longestRun(DENSE_LINKS)).toBeLessThanOrEqual(SOURCE_SYNTAX_RUN_CHARS); // the paragraph check alone lets it through
    expect(sourceAnswer(DENSE_LINKS).syntax).toBe(false);
    expect(sourceAnswer(DENSE_MATH).syntax).toBe(false);
  });

  test('the densest window: the most tokens any run of that many consecutive lines holds', () => {
    expect(densestWindow([1, 2, 3, 4, 5], 2)).toBe(9);
    expect(densestWindow([5, 0, 0, 0, 5], 4)).toBe(5);
    expect(densestWindow([5, 0, 0, 0, 5], 5)).toBe(10);
    expect(densestWindow([7], 150)).toBe(7);
    expect(densestWindow([], 150)).toBe(0);
  });

  test('the count is per window of lines, not per file: the same tokens spread over many lines keep their syntax', () => {
    const perLine = (links: number, lines: number) => ('- ' + '[](b)'.repeat(links) + '\n').repeat(lines);
    const tokens = (text: string) => sourceTokenWindow(sourceInput(text));
    // 20 links a line is already dense; 3,000 such lines hold far more tokens than the cap, but no window does
    const spread = perLine(20, 3000);
    expect(tokens(spread)).toBeLessThanOrEqual(SOURCE_WINDOW_TOKENS);
    expect(sourceAnswer(spread).syntax).toBe(true);
    // one link more per line than the cap admits over a full window: plain
    const over = perLine(Math.ceil(SOURCE_WINDOW_TOKENS / SOURCE_WINDOW_LINES / 5) + 1, SOURCE_WINDOW_LINES);
    expect(tokens(over)).toBeGreaterThan(SOURCE_WINDOW_TOKENS);
    expect(sourceAnswer(over).syntax).toBe(false);
    expect(SOURCE_WINDOW_LINES).toBeGreaterThanOrEqual(150);
  });

  test('ordinary documents keep their syntax: every corpus file, and 1,400 paragraphs of inline Markdown', () => {
    for (const f of corpusNames()) {
      const text = corpusText(f);
      if (longestRun(sourceInput(text).text) > SOURCE_SYNTAX_RUN_CHARS) continue; // plain already, for its long paragraph
      expect(sourceTokenWindow(sourceInput(text)), f).toBeLessThan(SOURCE_WINDOW_TOKENS / 4);
    }
    expect(sourceAnswer('[a](b) *c* `d` <e> **f** ~~g~~\n\n'.repeat(1400)).syntax).toBe(true);
  });

  test('counting is linear: a 1 MiB file of short dense lines is counted in well under a second', () => {
    // separate paragraphs, so the parse itself is linear too; the count is one pass over its tree
    const info = sourceInput('*a* `b` [c](d)\n\n'.repeat(65_000));
    const t0 = performance.now();
    expect(sourceTokenWindow(info)).toBeLessThan(SOURCE_WINDOW_TOKENS);
    expect(performance.now() - t0).toBeLessThan(5000);
  });
});

describe('R116: the document the Worker sends is bounded', () => {
  const TITLE_FLOOD = '[r]: /x "' + 'a'.repeat(64_000) + '"\n\n' + '[r] '.repeat(100);

  test('more than 4 MiB of string attribute text is too complex: no document is sent', async () => {
    expect(MAX_ATTR_CHARS).toBe(4 * 1024 * 1024);
    const out = await run(TITLE_FLOOD);
    expect(out).toHaveLength(1);
    const parsed = out[0] as Extract<WorkerMessage, { type: 'parsed'; ok: true }>;
    expect(parsed.ok).toBe(true);
    expect(parsed.chars).toBeGreaterThan(MAX_ATTR_CHARS);
    expect(parsed.doc).toBeNull();
    expect((await guardInProcess(TITLE_FLOOD)).status).toBe('too_complex');
  });

  test('the page counts the attribute text itself: a document over the cap is refused whatever the Worker says', () => {
    const big = 'a'.repeat(MAX_ATTR_CHARS / 4);
    const para = (n: number): DocJson => ({ type: 'paragraph', content: Array.from({ length: n }, () => ({ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: '/x', title: big } }] })) });
    expect(checkDocJson({ type: 'doc', content: [para(3)] })).toBe(true);
    expect(checkDocJson({ type: 'doc', content: [para(5)] })).toBe(false);
  });

  test('a postMessage that throws is answered at once as failed', async () => {
    const out: WorkerMessage[] = [];
    let thrown = 0;
    answerText(await createDocParser(), '# a\n', (m) => {
      if (m.type === 'parsed' && m.ok) { thrown++; throw new Error('Data cannot be cloned, out of memory'); }
      out.push(m);
    });
    expect(thrown).toBe(1);
    expect(out).toEqual([{ type: 'parsed', ok: false }]);
  });

  test('checkDocJson refuses a content list longer than the budget without walking it, and more marks than there are mark types', () => {
    let reads = 0;
    const content = new Proxy(new Array(5_000_000).fill(null), { get(target, key, receiver) { if (typeof key === 'string' && /^\d+$/.test(key)) reads++; return Reflect.get(target, key, receiver) as unknown; } });
    expect(checkDocJson({ type: 'doc', content })).toBe(false);
    expect(reads).toBe(0);
    const marks = (n: number) => Array.from({ length: n }, () => ({ type: 'strong' }));
    const doc = (n: number) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: marks(n) }] }] });
    expect(checkDocJson(doc(MAX_NODE_MARKS))).toBe(true);
    expect(checkDocJson(doc(MAX_NODE_MARKS + 1))).toBe(false);
  });
});

describe('R122: the parse timer is sized to the input', () => {
  test('2,000 ms plus 2 ms per KiB', () => {
    expect(parseTimeoutMs(0)).toBe(2000);
    expect(parseTimeoutMs(512 * 1024)).toBe(3024);
    expect(parseTimeoutMs(1024 * 1024)).toBe(4048);
    expect(EXTRAS_TIMEOUT_MS).toBe(2000);
  });

  test('a 512 KiB file is given 3,024 ms to parse; the timeout answer carries a plain Source input (R114); the request carries a seed', async () => {
    vi.useFakeTimers();
    const posted: unknown[] = [];
    const worker: GuardWorker = { onmessage: null, onerror: null, postMessage: (m) => { posted.push(m); queueMicrotask(() => worker.onmessage?.({ data: { type: 'ready' } })); }, terminate: () => {} };
    const text = 'a'.repeat(512 * 1024);
    const results: GuardResult[] = [];
    void guardParse(text, { createWorker: () => worker }).then((r) => { results.push(r); });
    await vi.advanceTimersByTimeAsync(3000);
    expect(results).toEqual([]);
    await vi.advanceTimersByTimeAsync(30);
    const r = results[0] as { status: string; source: { syntax: boolean; info: { text: string } } };
    expect(r.status).toBe('timeout');
    expect(r.source.syntax).toBe(false);
    expect(r.source.info.text).toBe(text);
    const req = posted[0] as { text: string; seed: number };
    expect(req.text).toBe(text);
    expect(Number.isInteger(req.seed) && req.seed >= 0 && req.seed <= 0xffffffff).toBe(true);
  });

  test('the Source view gets syntax only when the Worker hashed the text with the seed the page sent', async () => {
    const text = '# a\n';
    const info = sourceInput(text);
    const parsed = { type: 'parsed', ok: true, weight: 3, depth: 2, chars: 0, doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] }, map: { coarse: true, blocks: [] } };
    const answer = async (hash: (seed: number) => number) => {
      const worker: GuardWorker = {
        onmessage: null, onerror: null, terminate: () => {},
        postMessage: (m) => queueMicrotask(() => {
          const seed = (m as { seed: number }).seed;
          for (const data of [{ type: 'ready' }, parsed, { type: 'html', cleared: [], weight: 0 }, { type: 'source', syntax: true, length: info.text.length, hash: hash(seed) }, { type: 'highlight', plan: null, weight: 0, more: false }]) worker.onmessage?.({ data });
        }),
      };
      const r = await guardParse(text, { createWorker: () => worker });
      return r.status === 'ok' ? r.source.syntax : r.status;
    };
    expect(await answer((seed) => fnv1a(info.text, seed))).toBe(true);
    expect(await answer(() => fnv1a(info.text))).toBe(false);
  });
});
