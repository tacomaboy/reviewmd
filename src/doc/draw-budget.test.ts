// R111: the budget counts what the page draws (DOM elements and text nodes), not ProseMirror nodes; documents deeper than
// 100 are refused. R109: the Worker sends the document it built, and the source map, so the page never parses Markdown.
// R112: categories are answered cheapest first (source, html, highlight), and highlighting stops on time between blocks.
import { describe, expect, test } from 'vitest';
import { DRAW_BUDGET, EXTRAS_TIMEOUT_MS, fnv1a, MAX_DOC_DEPTH, type WorkerMessage } from './guard-protocol';
import { answerText, buildHighlightPlan, drawnWeight, parseChecked } from './guard-work';
import { createDocParser } from './renderer/schema';
import { sourceInput } from './source-state';

const fence = (lang: string, body: string) => '```' + lang + '\n' + body + '\n```\n';
const checked = async (md: string) => {
  const r = parseChecked(await createDocParser(), md);
  if (!r.ok) throw new Error('did not parse');
  return r;
};

describe('R111: the drawn-element budget', () => {
  test('the budget is 50,000 drawn elements, and documents whose DOM goes deeper than 80 levels are refused (R120)', () => {
    expect(DRAW_BUDGET).toBe(50_000);
    expect(MAX_DOC_DEPTH).toBe(80);
  });

  test('chips weigh what they draw: 8,000 math blocks, 8,000 Mermaid fences or 6,000 <br> blocks are over the budget', async () => {
    for (const md of ['$$\na\n$$\n\n'.repeat(8_000), fence('mermaid', 'a').repeat(8_000), '<br>\n\n'.repeat(6_000)]) {
      const r = await checked(md);
      expect(r.weight, md.slice(0, 12)).toBeGreaterThan(DRAW_BUDGET);
      expect(r.weight).toBe(drawnWeight(r.doc).weight);
    }
  });

  test('Mermaid reserves a button and its label only after the first 50 diagrams', async () => {
    const diagram = fence('mermaid', 'a');
    expect((await checked(diagram.repeat(50))).weight).toBe(1 + 50 * 7);
    expect((await checked(diagram.repeat(51))).weight).toBe(1 + 50 * 7 + 9);
    expect((await checked(diagram.repeat(5_566))).weight).toBe(49_995);
    expect((await checked(diagram.repeat(5_567))).weight).toBeGreaterThan(DRAW_BUDGET);
    expect((await checked(diagram)).depth).toBe(5);
    expect(await checked(fence('mermaid', ''))).toMatchObject({ weight: 7, depth: 4 });
  });

  test('a table also weighs its columns (table layout resolves every column): 16,665 columns in one row is over the budget', async () => {
    const wide = (n: number) => '| ' + 'a | '.repeat(n) + '\n|' + ' - |'.repeat(n) + '\n';
    expect((await checked(wide(16_665))).weight).toBeGreaterThan(DRAW_BUDGET);
    // one more column: its header cell, paragraph and text, plus 3 for the column
    expect((await checked(wide(11))).weight - (await checked(wide(10))).weight).toBe(3 + 3);
  });

  test('an empty heading weighs what it draws (the heading and its trailing break)', async () => {
    const r = await checked('#\n'.repeat(100));
    expect(r.weight).toBe(1 + 100 * 2); // the document's own element, then two per heading
  });

  test('depth: 100 nested lists or 200 nested quotes are deeper than 100; 20 nested lists are not', async () => {
    expect((await checked('- '.repeat(100) + 'a\n')).depth).toBeGreaterThan(MAX_DOC_DEPTH);
    expect((await checked('>'.repeat(200) + ' a\n')).depth).toBeGreaterThan(MAX_DOC_DEPTH);
    expect((await checked('- '.repeat(20) + 'a\n')).depth).toBeLessThanOrEqual(MAX_DOC_DEPTH);
  });

  test('build-marks #0: each highlight range draws a span, so it counts against the budget', async () => {
    const r = await checked(fence('js', '1').repeat(20));
    // each one-character block becomes one span around its text: one element more per block
    const plan = buildHighlightPlan(r.doc, { budget: 10 });
    expect(plan.blocks.map((b) => b !== null)).toEqual([...Array(10).fill(true), ...Array(10).fill(false)]);
  });

  test('R112: highlighting stops between blocks once its time is up; the blocks after it stay plain', async () => {
    const r = await checked(fence('js', 'const a = 1;').repeat(5));
    let t = 0;
    // R121: a block is started only if its worst case still fits, so the deadline sits a little after the second start
    const plan = buildHighlightPlan(r.doc, { deadline: 1.5, now: () => t++ });
    expect(plan.blocks.map((b) => b !== null)).toEqual([true, true, false, false, false]);
  });
});

describe('R109/R112: what the Worker sends, in order', () => {
  const run = async (md: string, now?: () => number) => {
    const out: WorkerMessage[] = [];
    answerText(await createDocParser(), md, (m) => out.push(structuredClone(m)), { now });
    return out;
  };

  test('parsed carries the document as JSON and the source map; then html, source, highlight (R121: the hard-bounded one first)', async () => {
    const md = '# Title\n\n<b>hi</b>\n\n' + fence('js', 'const a = 1;');
    const out = await run(md);
    expect(out.map((m) => m.type)).toEqual(['parsed', 'html', 'source', 'highlight']);
    const parsed = out[0] as Extract<WorkerMessage, { type: 'parsed'; ok: true }>;
    const r = await checked(md);
    expect(parsed.doc).toEqual(r.doc.toJSON());
    expect(parsed.map).toEqual({ coarse: r.map.coarse, blocks: r.map.blocks, quoteRuns: r.map.quoteRuns });
    expect(parsed.weight).toBe(r.weight);
    const source = out[2] as Extract<WorkerMessage, { type: 'source' }>;
    const info = sourceInput(md);
    expect(source).toEqual({ type: 'source', syntax: true, length: info.text.length, hash: fnv1a(info.text) });
  });

  test('a document over the budget or too deep is sent without its document, and nothing follows', async () => {
    for (const md of ['$$\na\n$$\n\n'.repeat(8_000), '- '.repeat(100) + 'a\n']) {
      const out = await run(md);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ type: 'parsed', ok: true, doc: null, map: null });
    }
  });

  test('the highlighting deadline is the answers timer, counted from parsed, less a margin', async () => {
    let t = 0;
    const out = await run(fence('js', 'const a = 1;').repeat(3), () => (t += EXTRAS_TIMEOUT_MS / 2));
    const hl = out.find((m) => m.type === 'highlight') as Extract<WorkerMessage, { type: 'highlight' }>;
    expect(hl.plan!.blocks.every((b) => b === null)).toBe(true);
  });
});
