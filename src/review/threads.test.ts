import { describe, expect, test } from 'vitest';
import type { Comment, Thread } from '../../shared/gateway/types';
import { encodeAnchorComment, encodeProposalComment, type AnchorMeta, type ProposalMeta } from '../../shared/metadata';
import { isLowTrust, placeThreads } from './threads';

const ctx = { path: 'docs/guide.md', lineCount: 10 };
const anchor: AnchorMeta = {
  v: 1, path: ctx.path, line: 3, blobSha: 'a'.repeat(40),
  quote: { exact: 'guide', prefix: 'the ', suffix: ' is' },
};
const proposal: ProposalMeta = {
  v: 1, path: ctx.path, startLine: 2, endLine: 3, blobSha: anchor.blobSha,
  original: 'the guide\nis here', replacement: 'the manual\nis here',
};

function comment(overrides: Partial<Comment> = {}): Comment {
  return {
    id: 'c1', author: { login: 'octo', avatarUrl: '' }, association: 'MEMBER',
    body: 'A comment', bodyHtml: '<p>A comment</p>', createdAt: '', updatedAt: '',
    state: 'SUBMITTED', editor: null, ...overrides,
  };
}

function thread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: 't1', path: ctx.path, subjectType: 'LINE', line: 4, startLine: null, originalLine: 4,
    diffSide: 'RIGHT', startDiffSide: null,
    isResolved: false, isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: false,
    viewerCanReply: true, comments: [comment()], ...overrides,
  };
}

describe('placeThreads', () => {
  test('metadata in a reply is ignored', () => {
    const body = encodeAnchorComment('An anchored reply', anchor, { visibleQuote: false });
    const t = thread({ comments: [comment(), comment({ id: 'c2', body })] });
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'line', thread: t, startLine: 4, endLine: 4 }]);
  });

  test('anchored metadata with a mismatched path gives plain file placement', () => {
    const body = encodeAnchorComment('An anchored comment', { ...anchor, path: 'docs/other.md' }, { visibleQuote: true });
    const t = thread({ subjectType: 'FILE', line: null, comments: [comment({ body })] });
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'file', thread: t }]);
  });

  test('outdated when line is null or beyond lineCount', () => {
    const missing = thread({ line: null });
    const beyond = thread({ id: 't2', line: ctx.lineCount + 1 });
    expect(placeThreads([missing, beyond], ctx)).toEqual([
      { kind: 'outdated', thread: missing }, { kind: 'outdated', thread: beyond },
    ]);
  });

  test('first-time contributor proposal is collapsed', () => {
    const body = encodeProposalComment('A proposal', proposal);
    const t = thread({ subjectType: 'FILE', line: null, comments: [comment({ body, association: 'FIRST_TIME_CONTRIBUTOR' })] });
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'proposal', thread: t, meta: proposal, consistent: true, collapsed: true }]);
  });

  test('pending comments keep state PENDING for draft styling', () => {
    const t = thread({ comments: [comment({ state: 'PENDING' })] });
    expect(placeThreads([t], ctx)[0]?.thread.comments[0]?.state).toBe('PENDING');
  });

  test('keeps only threads for the current path, in order and by reference, including resolved threads', () => {
    const first = thread({ id: 't2', line: 8 });
    const other = thread({ id: 't3', path: 'docs/other.md' });
    const resolved = thread({ id: 't1', line: 2, isResolved: true });
    const placements = placeThreads([first, other, resolved], ctx);
    expect(placements).toHaveLength(2);
    expect(placements[0]?.thread).toBe(first);
    expect(placements[1]?.thread).toBe(resolved);
  });

  test.each([null, 'RIGHT'] as const)('keeps a valid multi-line range with startDiffSide %s', (startDiffSide) => {
    const t = thread({ startLine: 1, line: ctx.lineCount, startDiffSide });
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'line', thread: t, startLine: 1, endLine: ctx.lineCount }]);
  });

  test.each<Partial<Thread>>([
    { startLine: 0 }, { startLine: 5 }, { startLine: 2, startDiffSide: 'LEFT' },
  ])('collapses an invalid line range start (%j) to the end line', (overrides) => {
    const t = thread(overrides);
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'line', thread: t, startLine: 4, endLine: 4 }]);
  });

  test.each<Partial<Thread>>([
    { line: 0 }, { diffSide: 'LEFT' }, { isOutdated: true },
  ])('marks a LINE thread outdated with %j', (overrides) => {
    const t = thread(overrides);
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'outdated', thread: t }]);
  });

  test('places a FILE anchor at its metadata line', () => {
    const body = encodeAnchorComment('A file anchor', anchor, { visibleQuote: true });
    const t = thread({ subjectType: 'FILE', line: null, comments: [comment({ body })] });
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'anchored', thread: t, line: anchor.line, endLine: anchor.line, quote: anchor.quote }]);
    // F-39: the same file as when the comment was written, so the line is trusted.
    expect(placeThreads([t], { ...ctx, blobSha: anchor.blobSha })).toEqual([{ kind: 'anchored', thread: t, line: anchor.line, endLine: anchor.line, quote: anchor.quote }]);
  });

  test('marks a FILE anchor on a file that has changed since, so its line is only a hint (F-39)', () => {
    const body = encodeAnchorComment('A file anchor', anchor, { visibleQuote: true });
    const t = thread({ subjectType: 'FILE', line: null, comments: [comment({ body })] });
    expect(placeThreads([t], { ...ctx, blobSha: 'b'.repeat(40) })).toEqual([{ kind: 'anchored', thread: t, line: anchor.line, endLine: anchor.line, quote: anchor.quote, changed: true }]);
    // Its old line may be past the end of the new text: the text is searched for, not the line.
    const far = encodeAnchorComment('A file anchor', { ...anchor, line: 40 }, { visibleQuote: true });
    const beyond = thread({ id: 't2', subjectType: 'FILE', line: null, comments: [comment({ body: far })] });
    expect(placeThreads([beyond], { ...ctx, blobSha: 'b'.repeat(40) })).toEqual([{ kind: 'anchored', thread: beyond, line: ctx.lineCount, endLine: ctx.lineCount, quote: anchor.quote, changed: true }]);
  });

  test('marks a FILE anchor outdated when its metadata line is beyond the file', () => {
    const body = encodeAnchorComment('A file anchor', { ...anchor, line: ctx.lineCount + 1 }, { visibleQuote: true });
    const t = thread({ subjectType: 'FILE', line: null, comments: [comment({ body })] });
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'outdated', thread: t }]);
  });

  test('places a LINE anchor at the current GitHub line', () => {
    const body = encodeAnchorComment('A line anchor', anchor, { visibleQuote: false });
    const t = thread({ comments: [comment({ body })] });
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'anchored', thread: t, line: t.line, endLine: t.line, quote: anchor.quote }]);
    // GitHub keeps a LINE thread's lines current, so a changed file does not make them a guess.
    expect(placeThreads([t], { ...ctx, blobSha: 'b'.repeat(40) })).toEqual([{ kind: 'anchored', thread: t, line: t.line, endLine: t.line, quote: anchor.quote }]);
  });

  test('a LINE anchor over several lines is searched for from its first line and keeps the whole range (F-17)', () => {
    const body = encodeAnchorComment('A line anchor', anchor, { visibleQuote: false });
    const t = thread({ startLine: 2, line: 9, startDiffSide: 'RIGHT', comments: [comment({ body })] });
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'anchored', thread: t, line: 2, endLine: 9, quote: anchor.quote }]);
    const invalid = thread({ id: 't2', startLine: 2, line: 9, startDiffSide: 'LEFT', comments: [comment({ body })] });
    expect(placeThreads([invalid], ctx)).toEqual([{ kind: 'anchored', thread: invalid, line: 9, endLine: 9, quote: anchor.quote }]);
  });

  test('an anchor on a removed line is outdated even when its metadata line is in range', () => {
    const body = encodeAnchorComment('A line anchor', anchor, { visibleQuote: false });
    const t = thread({ diffSide: 'LEFT', comments: [comment({ body })] });
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'outdated', thread: t }]);
  });

  test('keeps an inconsistent LINE proposal expanded when its first author is trusted', () => {
    const body = encodeProposalComment('A proposal', proposal).replace('the manual', 'the handbook');
    const t = thread({ comments: [comment({ body }), comment({ id: 'c2', association: 'NONE' })] });
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'proposal', thread: t, meta: proposal, consistent: false, collapsed: false }]);
  });

  test('marks a proposal outdated when its metadata range extends beyond the file', () => {
    const body = encodeProposalComment('A proposal', { ...proposal, endLine: ctx.lineCount + 1 });
    const t = thread({ subjectType: 'FILE', line: null, comments: [comment({ body })] });
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'outdated', thread: t }]);
  });

  test('a proposal on an outdated LINE thread is outdated even when its metadata range is in range', () => {
    const body = encodeProposalComment('A proposal', proposal);
    const t = thread({ isOutdated: true, comments: [comment({ body })] });
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'outdated', thread: t }]);
  });

  test('a line thread GitHub placed on a newer version has no place in the text on screen (F-16)', () => {
    const body = encodeAnchorComment('A line anchor', anchor, { visibleQuote: false });
    const plain = { ...thread(), newerVersion: true as const };
    const anchored = { ...thread({ id: 't2', comments: [comment({ body })] }), newerVersion: true as const };
    const outdated = { ...thread({ id: 't3', isOutdated: true }), newerVersion: true as const };
    expect(placeThreads([plain, anchored, outdated], ctx)).toEqual([
      { kind: 'newer', thread: plain }, { kind: 'newer', thread: anchored }, { kind: 'newer', thread: outdated },
    ]);
  });

  test('places a thread with no comments without metadata', () => {
    const t = thread({ comments: [] });
    expect(placeThreads([t], ctx)).toEqual([{ kind: 'line', thread: t, startLine: 4, endLine: 4 }]);
  });

  test('only plain FILE threads remain current for an empty file', () => {
    const plain = thread({ subjectType: 'FILE', line: null, isOutdated: true });
    const line = thread({ id: 't2', line: 1 });
    const anchorBody = encodeAnchorComment('A file anchor', { ...anchor, line: 1 }, { visibleQuote: true });
    const anchored = thread({ id: 't3', subjectType: 'FILE', line: null, comments: [comment({ body: anchorBody })] });
    const proposalBody = encodeProposalComment('A proposal', { ...proposal, startLine: 1, endLine: 1 });
    const proposed = thread({ id: 't4', subjectType: 'FILE', line: null, comments: [comment({ body: proposalBody })] });
    expect(placeThreads([plain, line, anchored, proposed], { ...ctx, lineCount: 0 })).toEqual([
      { kind: 'file', thread: plain },
      { kind: 'outdated', thread: line },
      { kind: 'outdated', thread: anchored },
      { kind: 'outdated', thread: proposed },
    ]);
  });
});

describe('isLowTrust', () => {
  test.each([
    ['OWNER', false], ['MEMBER', false], ['COLLABORATOR', false], ['CONTRIBUTOR', false],
    ['NONE', true], ['FIRST_TIMER', true], ['FIRST_TIME_CONTRIBUTOR', true], ['MANNEQUIN', true],
    ['', true], ['FUTURE_VALUE', true],
  ] as const)('classifies association %j with isLowTrust = %s', (association, lowTrust) => {
    expect(isLowTrust(association)).toBe(lowTrust);
  });
});
