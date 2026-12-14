// R116, R121, R122: what the Worker sends is bounded, each category is hard-bounded and posted as soon as it is done,
// and the parse timer is sized to the input.
import { ensureSyntaxTree } from '@codemirror/language';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  checkDocJson, checkDocMap, containerLines, DRAW_BUDGET, EXTRAS_TIMEOUT_MS, fnv1a, HIGHLIGHT_SLOW_GRAMMARS, MAX_ATTR_CHARS, MAX_NODE_MARKS, PARSE_TIMEOUT_MAX_MS, PARSE_TIMEOUT_PER_CONTAINER_KIB_MS, parseTimeoutMs, readWorkerMessage, SOURCE_NESTING_WORK, SOURCE_SYNTAX_RUN_CHARS, SOURCE_SYNTAX_RUN_MAX, SOURCE_SYNTAX_RUN_WORK, SOURCE_WINDOW_LINES,
  SOURCE_WINDOW_TOKENS, type DocJson, type WorkerMessage,
} from './guard-protocol';
import { answerText, densestWindow, longestRun, nestingWork, planHighlight, runCheck, sourceAnswer, sourceTokenWindow } from './guard-work';
import { guardParse, MAX_DOC_BYTES, type GuardResult, type GuardWorker } from './parse-guard';
import { createDocParser } from './renderer/schema';
import { sourceInput, sourceState } from './source-state';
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
    // F-50: over the limit, a run is plain when many of its characters can start inline syntax, or over SOURCE_SYNTAX_RUN_MAX
    expect(sourceAnswer('[]('.repeat(SOURCE_SYNTAX_RUN_CHARS / 3 + 1)).syntax).toBe(false);
    expect(sourceAnswer('x'.repeat(SOURCE_SYNTAX_RUN_MAX + 1)).syntax).toBe(false);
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

describe('F-50: one long table, numbered list or fence no longer costs the whole file its Source syntax', () => {
  // The three shapes the review measured, each over the 8,000 characters one paragraph may run to.
  const TABLE = '| # | Spec | Key | What it covers | Done | Date |\n| - | - | - | - | - | - |\n'
    + Array.from({ length: 80 }, (_, i) => `| ${i} | [Spec ${i}](docs/spec-${i}.md) | \`key_${i}\` | What row ${i} of the design covers, in a sentence | yes | 2026-12-${String((i % 28) + 1).padStart(2, '0')} |\n`).join('');
  const NUMBERED = Array.from({ length: 200 }, (_, i) => `${i + 1}. Run the migration for shard ${i + 1}, then check its logs and its metrics.\n`).join('');
  const FENCE = '```js\n' + Array.from({ length: 250 }, (_, i) => `const value${i} = compute(${i}, 'name ${i}');`).join('\n') + '\n```\n';
  // A paragraph the Source parser reads in one step at its worst cost: 12,400 characters of `[](`.
  const WORST = ('[]('.repeat(10) + '\n').repeat(400);

  test.each([['an 80-row six-column table', TABLE], ['a 200-item numbered list', NUMBERED], ['a 250-line fence', FENCE]])('%s keeps its syntax', (_n, md) => {
    expect(md.length).toBeGreaterThan(SOURCE_SYNTAX_RUN_CHARS);
    expect(sourceAnswer('# Design\n\nIntro.\n\n' + md + '\nAfter.\n').syntax).toBe(true);
  });

  test('the parts: a numbered list ends a run at every item, a fence and an HTML block are no run at all', () => {
    expect(longestRun(NUMBERED)).toBeLessThan(100);
    expect(longestRun(FENCE)).toBe(0);
    expect(longestRun('<div>\n' + 'a line of HTML\n'.repeat(1000) + '</div>\n\nafter\n')).toBe(6);
    expect(longestRun('<!--\n' + 'a comment\n\n'.repeat(1000) + '-->\nafter\n')).toBe(6);
    expect(longestRun('```\n' + 'code\n'.repeat(1000) + '```\nafter\n')).toBe(6);
    expect(longestRun('~~~~\n```\n' + 'code\n'.repeat(1000) + '~~~~~ \nafter\n')).toBe(6);
  });

  test.each([
    ['a paragraph after a fence closed at once', '```\n```\n' + WORST],
    ['a fence line inside an HTML block, then a paragraph', '<div>\n```\n</div>\n\n' + WORST],
    ['a fence line inside a comment that ends, then a paragraph', '<!--\n```\n-->\n' + WORST],
    ['a fence in a list item, then a paragraph after the item', '- a\n\n  ```\n\n' + WORST],
    ['a fence that is not one (a backtick in its info)', '``` a`b\n' + WORST],
    ['a closing fence with text after it, which does not close', '```\nx\n``` y\n```\n' + WORST],
    ['a tilde fence closed by tildes, not backticks', '~~~\n```\n~~~\n' + WORST],
    ['a shorter closing fence, which does not close', '````\n```\n````\n' + WORST],
    ['HTML that cannot interrupt a paragraph', 'text\n<x-a>\n' + WORST],
    ['HTML that ends on its first line', '<!-- note -->\n' + WORST],
    ['numbered lines that continue a paragraph', 'Intro line\n' + WORST.replace(/^/gm, '2. ').slice(0, -3)],
    ['numbered lines after a comment that ended', '<!--\n1. a -->\nfoo\n' + WORST.replace(/^/gm, '2. ').slice(0, -3)],
    ['a closing fence ended by a lone CR, where CodeMirror ends the line', '```\nx\n```\r' + WORST],
    ['a fence two columns in, closed at column 0', '  ```\n  x\n```\n' + WORST],
    ['HTML two columns in, whose fence line is HTML, then a paragraph', '  <div>\n```\n\n' + WORST],
    ['a fence in a list item that HTML ends, its fence lines HTML', '- a\n  ```\n<div>\n```\n```\n\n' + WORST],
    ['numbered lines after a bullet item', '- a\nfoo\n' + WORST.replace(/^/gm, '2. ').slice(0, -3)],
    ['numbered lines after a fence in a list item, whose numbered line was code', '- ```\n  text\n  1. a\ntext\n' + WORST.replace(/^/gm, '2. ').slice(0, -3)],
    ['numbered lines after a quote ended the list', '1. a\n> q\n' + WORST.replace(/^/gm, '2. ').slice(0, -3)],
  ])('%s: still plain', (_n, md) => {
    expect(sourceAnswer(md).syntax).toBe(false);
  });

  test('a long run keeps its syntax only while few of its characters can start inline syntax, and it is at most 32,000 characters', () => {
    const row = (cells: string) => `| ${cells} |\n`;
    // 400 rows of two links and a code span: 10,400 characters, 2,400 of which can start inline syntax (25 million)
    expect(sourceAnswer(row('[a](b) | [c](d) | `e`').repeat(400)).syntax).toBe(false);
    // the same length of plain cells keeps it
    expect(sourceAnswer(row('aaaaaa | cccccc | eeeee').repeat(400)).syntax).toBe(true);
    // a plain run over 32,000 characters does not
    expect(sourceAnswer(row('aaaaaa | cccccc | eeeee').repeat(1200)).syntax).toBe(false);
    expect(SOURCE_SYNTAX_RUN_MAX).toBe(32_000);
    expect(SOURCE_SYNTAX_RUN_WORK).toBe(21_000_000);
  });

  test('it never undercounts: in 20,000 seeded random documents, no paragraph the Source parser reads is longer than the longest run', () => {
    const lines = ['', '   ', 'text', 'more text', '*em* text', '**b** x', '[a](b)', '_u_ x', '`c` x', '2023 year', '1. a', '2. b', '1.', '3)',
      '10. x', '1. ```', '1. **b**', '1. <div>', '1.      code', '- a', '-', '* b', '- ```', '  - d', '- 1. a', '> q', '> ```', '>', '> 1. a',
      '> <div>', '```', '````', '~~~', '``` js', '```a`b', ' ```', '  ```', '   ```', '    ```', '\t```', '``` x', '<div>', '</div>', '<!--',
      '-->', '<!-- x -->', '<?', '?>', '<x-a>', '<x-a b="c">', '  <div>', ' <!--', '<script>', '</script>', '<![CDATA[', ']]>', '<!A', '<p>',
      '  <x-a>', '# h', '===', '---', '***', '== x', '-->x', '  indented', '    code', ' 1. a', '  2. b', '   3. c', '    4. d', '  text',
      '     deep', 'a -->', 'x ?>', '[foo]: /url', '1. a -->', '2. </div>'];
    const READ = new Set(['Paragraph', 'SetextHeading1', 'SetextHeading2']);
    let seed = 12345;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let k = 0; k < 20_000; k++) {
      let doc = '';
      for (let i = 2 + rnd(14); i > 0; i--) {
        const line = lines[rnd(lines.length)]!;
        doc += (/[a-z]$/.test(line) && rnd(2) ? line + ' ' + 'y'.repeat(rnd(300)) : line) + (rnd(25) === 0 ? '\r' : rnd(25) === 0 ? '\r\n' : '\n');
      }
      const info = sourceInput(doc);
      const state = sourceState(info, { syntax: true });
      let read = 0;
      ensureSyntaxTree(state, state.doc.length, 60_000)!.iterate({ enter: (n) => { if (READ.has(n.name)) read = Math.max(read, n.to - n.from); } });
      expect(runCheck(info.text).longest, JSON.stringify(doc)).toBeGreaterThanOrEqual(read);
    }
  });

  test('the check stays linear: 1 MiB of fence lines, numbered lines and table rows', () => {
    for (const md of ['```\n' + 'x\n'.repeat(500_000), '1. a\n'.repeat(200_000), '| a |\n'.repeat(170_000)]) {
      const t0 = performance.now();
      longestRun(md);
      expect(performance.now() - t0).toBeLessThan(500);
    }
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
    // 20 links a line is already dense; 600 such lines hold more tokens than the cap, but no window does. Kept to 600
    // lines because sourceAnswer also holds the whole syntax tree to the 150 ms budget (R105): 3,000 lines took 50-100 ms
    // here and ran past the budget on CI's slower runner, which is that guard working, not this one failing.
    const lines = 600;
    const spread = perLine(20, lines);
    expect(tokens(perLine(20, 1)) * lines).toBeGreaterThan(SOURCE_WINDOW_TOKENS);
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

describe('R127: the Worker categories stay bounded and independent', () => {
  const TAIL = '$$\n\n' + fence('js', 'const a = 1; // b') + '\n<details>\n<summary>More</summary>\n\nBody.\n\n</details>\n\n<p align="center"><img src="docs/logo.png" alt="Logo" width="120"></p>\n';
  const DEEP_MATH = '# Title\n\n$$\n' + '- '.repeat(3999) + 'a\n' + '\n'.repeat(60_000) + TAIL;
  const DEEP_FRONT = '---\n' + '- '.repeat(3999) + 'a\n' + '\n'.repeat(60_000) + '---\n\n' + fence('js', 'const a = 1; // b');
  // an empty line between the items keeps every paragraph short, and the items nested
  const DEEP_INDENT = '$$\n' + Array.from({ length: 600 }, (_, i) => ' '.repeat(2 * i) + '- a').join('\n\n') + '\n' + '\n'.repeat(60_000) + TAIL;

  test('nesting work: for every line, the list and quote levels that can be open on it, summed', () => {
    expect(nestingWork('a\nb\n')).toBe(0);
    expect(nestingWork('- a\n')).toBe(1);
    expect(nestingWork('- - - a\n\n\n')).toBe(9); // three levels stay open over the two empty lines
    expect(nestingWork('> > 1. a\n')).toBe(3);
    expect(nestingWork('- a\n  - b\n    - c\n')).toBe(1 + 2 + 3); // nesting by indentation counts too
    expect(nestingWork('- - - a\n\nb\n\n\n')).toBe(6); // an unindented line after an empty one closes them all
    expect(nestingWork('- - - a\nb\n\n')).toBe(9); // without the empty line before it, it may continue the paragraph
    expect(nestingWork('\t- a\n')).toBe(3); // a tab indents four columns
    expect(nestingWork('-a\n*b*\n1.x\n')).toBe(0); // not markers
  });

  test.each([['inside $$', DEEP_MATH], ['inside front matter', DEEP_FRONT], ['nested by indentation', DEEP_INDENT]])('3,999 open list levels and 60,000 empty lines %s: answered plain by the linear check, in no time', (_n, text) => {
    expect(longestRun(text)).toBeLessThanOrEqual(SOURCE_SYNTAX_RUN_CHARS); // the paragraph check alone lets it through
    expect(nestingWork(sourceInput(text).text)).toBeGreaterThan(SOURCE_NESTING_WORK);
    const t0 = performance.now();
    expect(sourceAnswer(text).syntax).toBe(false);
    expect(performance.now() - t0).toBeLessThan(150);
  });

  test('that file keeps its previews and its highlighting', async () => {
    const out = await run(DEEP_MATH);
    expect((out.find((m) => m.type === 'html') as Extract<WorkerMessage, { type: 'html' }>).cleared).toContain(true);
    expect(lastHighlight(out).plan?.blocks.some((b) => b !== null && b.ranges.length > 0)).toBe(true);
  });

  test('ordinary nesting keeps its syntax: every corpus file, and a long list nested eight deep', () => {
    for (const f of corpusNames()) expect(nestingWork(sourceInput(corpusText(f)).text), f).toBeLessThan(SOURCE_NESTING_WORK / 20);
    const deep = Array.from({ length: 20_000 }, (_, i) => '  '.repeat(i % 8) + '- item\n').join('\n');
    expect(nestingWork(deep)).toBeLessThan(SOURCE_NESTING_WORK);
    expect(sourceAnswer('- a\n  - b\n    - c\n\n      text\n').syntax).toBe(true);
  });

  test('a source check that overruns does not cost the file its highlighting: the highlight deadline is not shrunk by it', async () => {
    let t = 0;
    const slowSource: typeof sourceAnswer = (raw, o) => { t += 3000; return sourceAnswer(raw, o); };
    const out = await run(README, { now: () => t, work: { source: slowSource } });
    expect(kinds(out)).toEqual(['parsed', 'html', 'source', 'highlight']);
    expect(lastHighlight(out).plan?.blocks.some((b) => b !== null && b.ranges.length > 0)).toBe(true);
  });

  test('ini and toml are estimated with the slow grammars: a large block is not started late in the window', async () => {
    const parse = await createDocParser();
    const code = ('.0true'.repeat(165) + '\n').repeat(20).slice(0, 19_751);
    const started = (lang: string) => planHighlight(parse(fence(lang, code)), { deadline: 700, now: () => 0 }).plan.blocks[0] !== null;
    for (const lang of ['ini', 'toml']) expect(started(lang), lang).toBe(false);
    expect(HIGHLIGHT_SLOW_GRAMMARS).toEqual(expect.arrayContaining(['ini', 'toml']));
  });

  test('a highlighter that throws after posting part of the plan: the last message carries that part, not nothing', async () => {
    const text = fence('js', 'const a = 1;') + '\n' + fence('js', 'const b = 2;') + '\n' + fence('js', 'const c = 3;');
    // every look at the clock costs 60 ms, so the plan so far is posted after each block; find when the first post happens
    let t = 0;
    let firstPostAt = 0;
    answerText(await createDocParser(), text, (m) => { if (m.type === 'highlight' && firstPostAt === 0) firstPostAt = t; }, { now: () => (t += 60) });
    expect(firstPostAt).toBeGreaterThan(0);
    // the same run again, with a clock that breaks right after that first post
    t = 0;
    const out: WorkerMessage[] = [];
    answerText(await createDocParser(), text, (m) => out.push(m), { now: () => { t += 60; if (t > firstPostAt + 60) throw new Error('the clock broke'); return t; } });
    const hl = out.filter((m): m is Hl => m.type === 'highlight');
    expect(hl.length).toBeGreaterThanOrEqual(2);
    expect(hl[0]!.more).toBe(true);
    const last = hl.at(-1)!;
    expect(last.more).toBe(false);
    expect(last.plan).toEqual(hl.at(-2)!.plan);
    expect(last.weight).toBe(hl.at(-2)!.weight);
    expect(last.plan?.blocks[0]).not.toBeNull();
    expect(readWorkerMessage(last)).toEqual(last);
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

describe('R128: hardening', () => {
  const block = { from: 0, to: 1, startLine: 1, endLine: 1, pmPos: 0, pmSize: 1 };

  test('checkDocMap counts a list before it walks it: five million blocks, or five million children, are refused without being read', () => {
    let reads = 0;
    const counted = <T,>(items: T[]) => new Proxy(items, { get(target, key, receiver) { if (typeof key === 'string' && /^\d+$/.test(key)) reads++; return Reflect.get(target, key, receiver) as unknown; } });
    expect(checkDocMap({ coarse: false, blocks: counted(new Array(5_000_000).fill(block)) })).toBe(false);
    expect(reads).toBe(0);
    expect(checkDocMap({ coarse: false, blocks: [{ ...block, children: counted(new Array(5_000_000).fill(block)) }] })).toBe(false);
    expect(reads).toBe(0);
    // within the budget it is read as before
    expect(checkDocMap({ coarse: false, blocks: [{ ...block, children: [block, block] }, block] })).toBe(true);
    expect(checkDocMap({ coarse: false, blocks: [{ ...block, children: [{ ...block, pmPos: -1 }] }] })).toBe(false);
    expect(checkDocMap({ coarse: false, blocks: new Array(DRAW_BUDGET).fill(block) })).toBe(true);
    expect(checkDocMap({ coarse: false, blocks: new Array(DRAW_BUDGET + 1).fill(block) })).toBe(false);
  });

  test.each([
    ['not an array', { pos: 0, from: 0, length: 1 }],
    ['an entry that is not a record', [null]],
    ['an entry that is a number', [1]],
    ['a negative pos', [{ pos: -1, from: 0, length: 1 }]],
    ['a fractional pos', [{ pos: 0.5, from: 0, length: 1 }]],
    ['a negative from', [{ pos: 0, from: -1, length: 1 }]],
    ['a fractional from', [{ pos: 0, from: 0.5, length: 1 }]],
    ['a negative length', [{ pos: 0, from: 0, length: -1 }]],
    ['a fractional length', [{ pos: 0, from: 0, length: 1.5 }]],
    ['a length of 0', [{ pos: 0, from: 0, length: 0 }]],
    ['unsorted runs', [{ pos: 5, from: 5, length: 1 }, { pos: 0, from: 0, length: 1 }]],
    ['overlapping runs', [{ pos: 0, from: 0, length: 3 }, { pos: 2, from: 3, length: 1 }]],
    ['from + length over MAX_DOC_BYTES', [{ pos: 0, from: MAX_DOC_BYTES, length: 1 }]],
  ])('checkDocMap refuses malformed quoteRuns: %s', (_name, quoteRuns) => {
    expect(checkDocMap({ coarse: false, blocks: [block], quoteRuns })).toBe(false);
  });

  test('checkDocMap accepts well-formed quoteRuns, and refuses an over-long list without walking it', () => {
    expect(checkDocMap({ coarse: false, blocks: [block], quoteRuns: [] })).toBe(true);
    expect(checkDocMap({ coarse: false, blocks: [block], quoteRuns: [{ pos: 0, from: 4, length: 3 }, { pos: 3, from: 10, length: 2 }, { pos: 9, from: MAX_DOC_BYTES - 1, length: 1 }] })).toBe(true);
    let reads = 0;
    const counted = <T,>(items: T[]) => new Proxy(items, { get(target, key, receiver) { if (typeof key === 'string' && /^\d+$/.test(key)) reads++; return Reflect.get(target, key, receiver) as unknown; } });
    expect(checkDocMap({ coarse: false, blocks: [block], quoteRuns: counted(new Array(MAX_DOC_BYTES + 1).fill({ pos: 0, from: 0, length: 1 })) })).toBe(false);
    expect(reads).toBe(0);
  });

  test('the parse timer follows the file\'s size in bytes, whatever its length in characters: 300,000 CJK characters (900,000 bytes) get 3,758 ms', async () => {
    vi.useFakeTimers();
    const worker: GuardWorker = { onmessage: null, onerror: null, postMessage: () => { queueMicrotask(() => worker.onmessage?.({ data: { type: 'ready' } })); }, terminate: () => {} };
    const text = '一'.repeat(300_000);
    expect(parseTimeoutMs(900_000)).toBe(3758);
    const results: GuardResult[] = [];
    void guardParse(text, { createWorker: () => worker }).then((r) => { results.push(r); });
    await vi.advanceTimersByTimeAsync(3700);
    expect(results).toEqual([]);
    await vi.advanceTimersByTimeAsync(70);
    expect(results.map((r) => r.status)).toEqual(['timeout']);
  });

  test('a text longer than 1 MiB in characters is too large without being measured in bytes', async () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    expect((await guardParse('a'.repeat(1_048_577), { createWorker: () => { throw new Error('no Worker is made'); } })).status).toBe('too_large');
    expect(encode).not.toHaveBeenCalled();
    encode.mockRestore();
    expect((await guardParse('一'.repeat(349_526), { createWorker: () => { throw new Error('no Worker is made'); } })).status).toBe('too_large'); // 1,048,578 bytes
  });
});

describe('R122: the parse timer is sized to the input', () => {
  test('2,000 ms plus 2 ms per KiB', () => {
    expect(parseTimeoutMs(0)).toBe(2000);
    expect(parseTimeoutMs(512 * 1024)).toBe(3024);
    expect(parseTimeoutMs(1024 * 1024)).toBe(4048);
    expect(EXTRAS_TIMEOUT_MS).toBe(2000);
  });

  // F-51: micromark's work grows with the number of containers it closes times the length of the document (each
  // restart of its flow moves every later event once), so 4,500 two-item lists took 2,505 ms against a 2,240 ms timer.
  const lists = (n: number) => Array.from({ length: n }, (_, i) => `Entry ${i}\n\n- item a\n- item b\n\n`).join('');
  test('F-51: lines that start a list item, a block quote or a footnote definition are counted, in one pass', () => {
    expect(containerLines('- a\n* b\n+ c\n1. d\n22) e\n> f\n>g\n[^x]: h\n  - i\n\t* j\n-\n1.\n')).toBe(12);
    expect(containerLines('text\n-not a list\n1.5 times\n**bold**\n+1\n#5\n\n    code\n')).toBe(0);
    expect(containerLines('a\r- b\r\n> c')).toBe(2);
    expect(containerLines('')).toBe(0);
    const big = '- a\n'.repeat(262_144);
    const t0 = performance.now();
    expect(containerLines(big)).toBe(262_144);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test('F-51: the timer adds time for each such line, per KiB, up to 20 s; without them it is what R122 set', () => {
    expect(parseTimeoutMs(1024 * 1024, 0)).toBe(4048);
    expect(parseTimeoutMs(10 * 1024, 100)).toBe(2020 + Math.ceil(100 * 10 * PARSE_TIMEOUT_PER_CONTAINER_KIB_MS));
    expect(parseTimeoutMs(1024 * 1024, 262_144)).toBe(PARSE_TIMEOUT_MAX_MS);
    expect(PARSE_TIMEOUT_MAX_MS).toBe(20_000);
    // The review's file: at least five times the 2,505 ms it took
    const md = lists(4_500);
    expect(parseTimeoutMs(new TextEncoder().encode(md).length, containerLines(md))).toBeGreaterThan(5 * 2_505);
  });

  test('F-51: 4,500 two-item lists (120 KiB) that take the Worker 2,600 ms are drawn, not timed out', async () => {
    vi.useFakeTimers();
    const md = lists(4_500);
    const info = sourceInput(md);
    const parsed = { type: 'parsed', ok: true, weight: 3, depth: 2, chars: 0, doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] }, map: { coarse: true, blocks: [] } };
    let say: (data: unknown) => void = () => {};
    const worker: GuardWorker = {
      onmessage: null, onerror: null, terminate: () => {},
      postMessage: (m) => {
        const seed = (m as { seed: number }).seed;
        say = (data) => worker.onmessage?.({ data });
        queueMicrotask(() => say({ type: 'ready' }));
        setTimeout(() => {
          for (const data of [parsed, { type: 'html', cleared: [], weight: 0 }, { type: 'source', syntax: true, length: info.text.length, hash: fnv1a(info.text, seed) }, { type: 'highlight', plan: null, weight: 0, more: false }]) say(data);
        }, 2_600);
      },
    };
    const results: GuardResult[] = [];
    void guardParse(md, { createWorker: () => worker }).then((r) => { results.push(r); });
    await vi.advanceTimersByTimeAsync(2_700);
    expect(results.map((r) => r.status)).toEqual(['ok']);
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
