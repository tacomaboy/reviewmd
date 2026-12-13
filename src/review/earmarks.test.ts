// @vitest-environment jsdom
import { Schema } from '@milkdown/kit/prose/model';
import { EditorState } from '@codemirror/state';
import { expect, test } from 'vitest';
import type { Thread } from '../../shared/gateway/types';
import { createReviewEditor } from '../doc/renderer/editor';
import { analyzeSource } from '../doc/source';
import type { SourceMap } from '../doc/sourcemap';
import { guarded } from '../doc/test-support/inprocess-worker';
import { buildDecorations, drawRenderedReview, drawSourceHighlights, makeEarmark, renderedReview, sourceReview } from './earmarks';
import { layoutCards } from './layout';
import type { Placement } from './threads';

const schema = new Schema({ nodes: { doc: { content: 'block' }, paragraph: { group: 'block', content: 'text*' }, code_block: { group: 'block', content: 'text*', code: true }, text: {} } });
const mapped = (body: string, code: boolean, leading = '') => {
  const block = schema.node(code ? 'code_block' : 'paragraph', null, schema.text(body));
  const doc = schema.node('doc', null, block);
  const info = analyzeSource(leading + (code ? `\`\`\`\n${body}\n\`\`\`` : body));
  const startLine = code ? 1 : info.lineCount;
  const map: SourceMap = { coarse: false, info, blocks: [{ from: leading.length, to: info.text.length, startLine, endLine: info.lineCount, pmPos: 0, pmSize: block.nodeSize }] };
  return { doc, map, showResolved: false };
};
const thread = (i: number, isResolved = false): Thread => ({
  id: `t${i}`, path: 'a.md', subjectType: 'LINE', line: 12, startLine: null, originalLine: 12,
  diffSide: 'RIGHT', startDiffSide: null, isResolved, isOutdated: false,
  viewerCanResolve: false, viewerCanUnresolve: false, viewerCanReply: false, comments: [],
});

test('ten threads on one long line stack, show one count, and highlight the whole paragraph', () => {
  const ctx = mapped('long text '.repeat(200), false, '\n'.repeat(11));
  const placements: Placement[] = Array.from({ length: 10 }, (_, i) => ({ kind: 'line', thread: thread(i), startLine: 12, endLine: 12 }));
  const drawn = buildDecorations(placements, ctx).find();
  const widgets = drawn.filter((d) => d.from === d.to);
  expect(widgets).toHaveLength(1);
  const { type } = widgets[0] as unknown as { type: { toDOM(): HTMLElement } };
  const element = type.toDOM();
  expect(element.getAttribute('aria-label')).toBe('10 comments');
  expect(element.dataset.count).toBe('10');
  expect(drawn.filter((d) => d.from !== d.to)).toEqual(expect.arrayContaining([expect.objectContaining({ from: 1, to: ctx.doc.content.size - 1 })]));
  expect(layoutCards(placements.map((p) => ({ id: p.thread.id, desiredTop: 20, height: 40 }))).map((p) => p.top))
    .toEqual(Array.from({ length: 10 }, (_, i) => 20 + 48 * i));
});

test('resolved threads have no earmark or highlight until shown', () => {
  const ctx = mapped('text', false);
  const placements: Placement[] = [{ kind: 'line', thread: thread(1, true), startLine: 1, endLine: 1 }];
  expect(buildDecorations(placements, ctx).find()).toEqual([]);
  expect(buildDecorations(placements, { ...ctx, showResolved: true }).find()).toHaveLength(2);
});

test('overlapping highlights retain the inner click target even when the whole line is selected', () => {
  const ctx = mapped('one exact phrase', false);
  const placements: Placement[] = [
    { kind: 'line', thread: thread(1), startLine: 1, endLine: 1 },
    { kind: 'anchored', thread: thread(2), line: 1, quote: { exact: 'exact', prefix: '', suffix: '' } },
  ];
  const review = renderedReview(placements, ctx);
  const spans = drawRenderedReview(ctx.doc, review, 't1').find().filter((d) => d.from !== d.to);
  expect(spans.map((d) => [d.from, d.to, d.spec.thread])).toEqual([[1, 5, 't1'], [5, 10, 't2'], [10, 17, 't1']]);
  const source = sourceReview(placements, false, EditorState.create({ doc: ctx.map.info.text }).doc, ctx.map.info, review.quotes);
  expect(source.markers.size).toBe(1);
  const drawn: Array<[number, number, string]> = [];
  drawSourceHighlights(source.highlights, 't1').between(0, 16, (from, to, { spec }) => {
    drawn.push([from, to, spec.attributes['data-thread']]);
  });
  expect(drawn).toEqual([[0, 4, 't1'], [4, 9, 't2'], [9, 16, 't1']]);
});

test('a line comment covers the last line of fenced code through the closing fence boundary', () => {
  const ctx = mapped('first\nlast', true);
  const spans = buildDecorations([{ kind: 'line', thread: thread(1), startLine: 3, endLine: 3 }], ctx).find();
  expect(spans.filter((d) => d.from !== d.to).map((d) => ctx.doc.textBetween(d.from, d.to))).toEqual(['last']);
});

test('earmarks expose the kind, accessible label, and count for multiple comments', () => {
  const labels = [
    ['filled', 1, '1 comment'], ['filled', 2, '2 comments'], ['outlined', 1, '1 draft comment'],
    ['outlined', 3, '3 draft comments'], ['grey', 2, 'Outdated comment'], ['file', 1, '1 comments on this file'],
  ] as const;
  for (const [kind, count, label] of labels) {
    const mark = makeEarmark(kind, count);
    expect(mark.classList.contains(`rmd-earmark-${kind}`)).toBe(true);
    expect(mark.getAttribute('role')).toBe('img');
    expect(mark.getAttribute('aria-label')).toBe(label);
    expect(mark.getAttribute('data-count')).toBe(count >= 2 ? String(count) : null);
  }
});

test.each(['filled', 'outlined', 'grey', 'file'] as const)('%s earmarks contain no text nodes', (kind) => {
  for (const count of [0, 1, 2, 10]) {
    expect(makeEarmark(kind, count).textContent, `count ${count}`).toBe('');
  }
});

test('a heading with an earmark keeps exactly its document text', async () => {
  const { doc } = await guarded('# Review spec\n');
  const host = document.createElement('div');
  const editor = await createReviewEditor(host, { doc, theme: 'light', mermaid: { render: async () => 'error' } });
  try {
    const placements: Placement[] = [1, 2].map((i) => ({ kind: 'line', thread: thread(i), startLine: 1, endLine: 1 }));
    editor.setDecorations(buildDecorations(placements, { doc: editor.doc, map: editor.sourceMap, showResolved: false }));
    const heading = host.querySelector('h1');
    expect(heading?.querySelector('.rmd-earmark')?.getAttribute('aria-label')).toBe('2 comments');
    expect(heading?.textContent).toBe('Review spec');
  } finally {
    editor.destroy();
  }
});

test.each(['paragraph', 'code block'])('5,000 one-character anchors in a 1,000,000-character %s stay below 500 ms', (kind) => {
  const ctx = mapped(`${'x'.repeat(500_000)}a${'x'.repeat(499_999)}`, kind === 'code block');
  const line = kind === 'code block' ? 2 : 1;
  const placements: Placement[] = Array.from({ length: 5000 }, (_, i) => ({ kind: 'anchored', thread: thread(i), line, quote: { exact: 'a', prefix: '', suffix: '' } }));
  const start = performance.now();
  const result = buildDecorations(placements, ctx);
  const duration = performance.now() - start;
  console.log(`R137 ${kind}: ${duration.toFixed(1)} ms`);
  expect(duration).toBeLessThan(500);
  const decorations = result.find();
  expect(decorations.filter((d) => d.from === d.to)).toHaveLength(1);
  expect(decorations.filter((d) => d.from < d.to).map(({ from, to }) => [from, to]))
    .toEqual([[1, 500_001], [500_001, 500_002], [500_002, 1_000_001]]);
});
