// @vitest-environment jsdom
import { Schema } from '@milkdown/kit/prose/model';
import { expect, test } from 'vitest';
import type { Comment, Thread } from '../../shared/gateway/types';
import { createReviewEditor } from '../doc/renderer/editor';
import { analyzeSource } from '../doc/source';
import { sourceDocument } from '../doc/source-state';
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
  const map: SourceMap = { coarse: false, info, blocks: [{ from: leading.length, to: info.text.length, startLine, endLine: info.lineCount, pmPos: 0, pmSize: block.nodeSize }],
    quoteRuns: [{ from: leading.length + (code ? 4 : 0), pos: 1, length: body.length }] };
  return { doc, map, showResolved: false };
};
const comment = (id: string, state: Comment['state'] = 'SUBMITTED'): Comment => ({
  id, state, author: null, association: 'NONE', body: '', bodyHtml: '', createdAt: '', updatedAt: '', editor: null,
});
const thread = (i: number, isResolved = false): Thread => ({
  id: `t${i}`, path: 'a.md', subjectType: 'LINE', line: 12, startLine: null, originalLine: 12,
  diffSide: 'RIGHT', startDiffSide: null, isResolved, isOutdated: false,
  viewerCanResolve: false, viewerCanUnresolve: false, viewerCanReply: false, comments: [comment(`c${i}`)],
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
  expect(element.getAttribute('aria-hidden')).toBe('true');
  expect(element.dataset.reviewPos).toBe(String(widgets[0].from));
  expect(element.dataset.count).toBe('10');
  expect(drawn.filter((d) => d.from !== d.to)).toEqual(expect.arrayContaining([expect.objectContaining({ from: 1, to: ctx.doc.content.size - 1 })]));
  expect(layoutCards(placements.map((p) => ({ id: p.thread.id, desiredTop: 20, height: 40 }))).map((p) => p.top))
    .toEqual(Array.from({ length: 10 }, (_, i) => 20 + 48 * i));
});

test('earmarks at one Rendered position merge and count replies while distinct Source positions keep their labels', () => {
  const ctx = mapped('body', false, '\n');
  const placements: Placement[] = [
    { kind: 'line', thread: { ...thread(1), comments: [comment('first'), comment('reply')] }, startLine: 1, endLine: 1 },
    { kind: 'line', thread: { ...thread(2), comments: [comment('draft', 'PENDING')] }, startLine: 2, endLine: 2 },
  ];
  const review = renderedReview(placements, ctx);
  expect([...review.anchors.values()]).toEqual([1, 1]);
  expect(review.marks).toEqual([{ pos: 1, kind: 'filled', count: 3, thread: 't1' }]);
  const source = sourceReview(placements, false, ctx.map.info);
  const labels: (string | null)[] = [];
  source.markers.between(0, ctx.map.info.text.length, (_, __, marker) => {
    const mark = marker.toDOM!(null as never) as HTMLElement;
    expect(mark.hasAttribute('aria-hidden')).toBe(false);
    labels.push(mark.getAttribute('aria-label'));
  });
  expect(labels).toEqual(['2 comments', '1 draft comment']);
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
  const source = sourceReview(placements, false, ctx.map.info, review.quotes);
  expect(source.markers.size).toBe(1);
  const drawn: Array<[number, number, string]> = [];
  drawSourceHighlights(source.highlights, 't1').between(0, 16, (from, to, { spec }) => {
    drawn.push([from, to, spec.attributes['data-thread']]);
  });
  expect(drawn).toEqual([[0, 4, 't1'], [4, 9, 't2'], [9, 16, 't1']]);
});

test.each([
  ['a\r\nb\rc\nd\n', 3, 4, 'd'],
  ['a\r\nb\rc\nd\n', 2, 2, 'b\nc'],
  ['a\r\nb\r\nc\r\n', 2, 2, 'b'],
  ['a\nb\nc\n', 2, 2, 'b'],
  ['a\rb\rc\r', 1, 1, 'a\rb\rc\r'],
] as const)('uses GitHub line numbering in %j on line %d', (text, line, displayLine, highlighted) => {
  const info = analyzeSource(text);
  const doc = sourceDocument(info);
  const review = sourceReview([{ kind: 'line', thread: thread(1), startLine: line, endLine: line }], false, info);
  const start = doc.line(displayLine).from;
  expect(review.markers.size).toBe(1);
  expect(review.markers.iter().from).toBe(start);
  expect(review.anchors.get('t1')).toBe(start);
  expect(review.highlights).toHaveLength(1);
  const [span] = review.highlights;
  expect(span.from).toBe(start);
  expect(doc.sliceString(span.from, span.to)).toBe(highlighted);
});

test('converts Source quote offsets across mixed line endings', () => {
  const info = analyzeSource('a\r\nb\rc needle\r\nd\n');
  const doc = sourceDocument(info);
  const quote = { exact: 'needle', prefix: '', suffix: '' };
  const from = info.text.indexOf(quote.exact);
  const review = sourceReview([{ kind: 'anchored', thread: thread(1), line: 2, quote }], false, info,
    new Map([['t1', { from, to: from + quote.exact.length }]]));
  const start = doc.line(3).from + 2;
  expect(review.markers.iter().from).toBe(doc.line(2).from);
  expect(review.anchors.get('t1')).toBe(start);
  expect(review.highlights).toEqual([{ from: start, to: start + quote.exact.length, thread: 't1' }]);
});

test.each([
  ['past the end of the text', (n: number) => ({ from: n - 2, to: n + 5 })],
  ['with from >= to', () => ({ from: 4, to: 4 })],
  ['with from > to', () => ({ from: 6, to: 3 })],
  ['with a negative from', () => ({ from: -1, to: 3 })],
])('ignores a Source quote span %s and uses the thread\'s line', (_what, span) => {
  const info = analyzeSource('one\r\ntwo needle\r\nthree\n');
  const doc = sourceDocument(info);
  const quote = { exact: 'needle', prefix: '', suffix: '' };
  const review = sourceReview([{ kind: 'anchored', thread: thread(1), line: 2, quote }], false, info, new Map([['t1', span(info.text.length)]]));
  const line = doc.line(2);
  expect(review.anchors.get('t1')).toBe(line.from);
  expect(review.highlights).toEqual([{ from: line.from, to: line.to, thread: 't1' }]);
});

test.each([
  ['[x](https://example.test/needle)needle\n', 'x', '', 32],
  ['See [the needle](https://e.test/needle) and needle again.', 'and ', ' again', 44],
  ['**needle** `needle` needle', '', ' needle needle', 2],
  ['**needle** `needle` needle', 'needle ', ' needle', 12],
  ['**needle** `needle` needle', 'needle needle ', '', 20],
  ['[x](https://example.test/needle "needle")needl&#101;\n', 'x', '', null],
] as const)('clips a Source quote to its visible characters in %s (%j / %j)', async (text, prefix, suffix, offset) => {
  const { doc, source } = await guarded(text);
  const host = document.createElement('div');
  const editor = await createReviewEditor(host, { doc, theme: 'light', mermaid: { render: async () => 'error' } });
  try {
    const placements: Placement[] = [{ kind: 'anchored', thread: thread(1), line: 1, quote: { exact: 'needle', prefix, suffix } }];
    const rendered = renderedReview(placements, { doc: editor.doc, map: editor.sourceMap, showResolved: false });
    const [match] = rendered.highlights;
    expect(editor.doc.textBetween(match.from, match.to)).toBe('needle');
    const wholeLine = { from: 0, to: text.trimEnd().length, thread: 't1' };
    const result = sourceReview(placements, false, source.info, rendered.quotes);
    expect(result.highlights).toEqual([offset === null ? wholeLine : { from: offset, to: offset + 6, thread: 't1' }]);
    expect(sourceReview(placements, false, source.info).highlights).toEqual([wholeLine]);
  } finally {
    editor.destroy();
  }
});

test('a line comment covers the last line of fenced code through the closing fence boundary', () => {
  const ctx = mapped('first\nlast', true);
  const spans = buildDecorations([{ kind: 'line', thread: thread(1), startLine: 3, endLine: 3 }], ctx).find();
  expect(spans.filter((d) => d.from !== d.to).map((d) => ctx.doc.textBetween(d.from, d.to))).toEqual(['last']);
});

test('earmarks expose the kind, accessible label, and count for multiple comments', () => {
  const labels = [
    ['filled', 1, '1 comment'], ['filled', 2, '2 comments'], ['outlined', 1, '1 draft comment'],
    ['outlined', 3, '3 draft comments'], ['grey', 2, 'Outdated comment'], ['file', 1, '1 comment on this file'],
    ['file', 3, '3 comments on this file'],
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
    expect(heading?.querySelector('.rmd-earmark')?.getAttribute('aria-hidden')).toBe('true');
    expect(heading?.querySelector<HTMLElement>('.rmd-hl')?.dataset.reviewPos).toBe('1');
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
