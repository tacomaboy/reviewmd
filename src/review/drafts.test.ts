import { describe, expect, test } from 'vitest';
import type { LineIndex } from '../../shared/diff/hunks';
import type { Gateway, GatewayErrorCode, OpData, OpName, OpRequest, OpResult, PrRef } from '../../shared/gateway/types';
import { encodeAnchorComment, parseReviewMdMeta } from '../../shared/metadata';
import { commentTooLong, editableText, ensurePendingReview, replyHint, startComment, startFileComment, TOO_LONG_MESSAGE } from './drafts';
import type { CommentStart } from './drafts';

const PR: PrRef = { owner: 'acme', repo: 'docs', number: 1 };
const HEAD = 'a'.repeat(40);
const BLOB = 'c'.repeat(40);
const err = (code: GatewayErrorCode): OpResult<never> => ({ ok: false, error: { code, message: 'x' } });
const ok = <N extends OpName>(data: OpData[N]): OpResult<N> => ({ ok: true, data });

type Handlers = { [N in OpName]?: (req: OpRequest<N>, n: number) => OpResult<N> };
function gateway(h: Handlers): { gw: Gateway; calls: OpRequest[] } {
  const calls: OpRequest[] = [];
  const gw: Gateway = {
    async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
      calls.push(req);
      const fn = h[req.op] as ((r: OpRequest<N>, n: number) => OpResult<N>) | undefined;
      if (!fn) throw new Error(`unexpected ${req.op}`);
      return fn(req, calls.filter((c) => c.op === req.op).length);
    },
  };
  return { gw, calls };
}

const index = (same: boolean): LineIndex => ({ hunkOf: () => 0, isAdded: () => true, sameHunk: () => same });
const quote = { exact: 'hello', prefix: 'a ', suffix: ' b' };
const start = (same: boolean, over: Partial<CommentStart> = {}): CommentStart => ({
  path: 'docs/spec.md', blobSha: BLOB, startLine: 3, endLine: 5, quote, body: 'Nice', lineIndex: index(same), reviewId: 'R1', ...over,
});
const draft = ok<'addDraftThread'>({ threadId: 'T1', commentId: 'C1' });

describe('startComment', () => {
  test('selection inside one hunk → LINE thread with anchor and no visible quote', async () => {
    const { gw, calls } = gateway({ addDraftThread: () => draft });
    const r = await startComment(gw, PR, start(true));
    expect(r.ok).toBe(true);
    const v = (calls[0] as OpRequest<'addDraftThread'>).vars;
    expect(v).toMatchObject({ reviewId: 'R1', path: 'docs/spec.md', subjectType: 'LINE', line: 5, startLine: 3 });
    expect(Object.keys(v).sort()).toEqual(['body', 'line', 'path', 'reviewId', 'startLine', 'subjectType']);
    expect(v.body.startsWith('Nice\n')).toBe(true);
    expect(v.body).not.toContain('> hello');
    const meta = parseReviewMdMeta(v.body, 'docs/spec.md');
    expect(meta).toEqual({ kind: 'anchor', meta: { v: 1, path: 'docs/spec.md', line: 3, blobSha: BLOB, quote } });
  });

  test('single-line selection sends no startLine', async () => {
    const { gw, calls } = gateway({ addDraftThread: () => draft });
    await startComment(gw, PR, start(true, { startLine: 4, endLine: 4 }));
    const v = (calls[0] as OpRequest<'addDraftThread'>).vars;
    expect(v.line).toBe(4);
    expect('startLine' in v).toBe(false);
  });

  test('selection outside hunks or across hunks → FILE thread with visible quote and anchor', async () => {
    const { gw, calls } = gateway({ addDraftThread: () => draft });
    await startComment(gw, PR, start(false));
    const v = (calls[0] as OpRequest<'addDraftThread'>).vars;
    expect(v.subjectType).toBe('FILE');
    expect('line' in v).toBe(false);
    expect('startLine' in v).toBe(false);
    expect(v.body.startsWith('> ```\n> hello\n> ```\n\nNice\n')).toBe(true);
    expect(parseReviewMdMeta(v.body, 'docs/spec.md')?.kind).toBe('anchor');
  });

  test('null thread keeps draft text and offers file-comment retry', async () => {
    let n = 0;
    const { gw, calls } = gateway({ addDraftThread: () => (++n === 1 ? err('invalid') : draft) });
    const c = start(true);
    const r = await startComment(gw, PR, c);
    expect(r).toEqual({ ok: false, error: { code: 'invalid', message: 'x' } });
    expect(c.body).toBe('Nice'); // the caller still holds the text
    const retry = await startFileComment(gw, PR, c);
    expect(retry.ok).toBe(true);
    const v = (calls[1] as OpRequest<'addDraftThread'>).vars;
    expect(v.subjectType).toBe('FILE');
    expect(v.body).toContain('> hello');
  });

  test('a comment too long to encode comes back as invalid without calling GitHub', async () => {
    const { gw, calls } = gateway({});
    const r = await startComment(gw, PR, start(true, { body: 'x'.repeat(70_000) }));
    expect(r).toEqual({ ok: false, error: { code: 'invalid', message: TOO_LONG_MESSAGE } });
    expect(calls).toHaveLength(0);
  });

  test('commentTooLong is checked against the longer file-comment shape', () => {
    expect(commentTooLong(start(true, { body: 'fine' }))).toBe(false);
    expect(commentTooLong(start(true, { body: 'x'.repeat(70_000) }))).toBe(true);
    // Fits as a line comment, but not once a file comment repeats the 1,000-character quote above it.
    const long = { exact: 'q'.repeat(1000), prefix: '', suffix: '' };
    const meta = { v: 1 as const, path: 'docs/spec.md', line: 3, blobSha: BLOB, quote: long };
    const lineOverhead = encodeAnchorComment('', meta, { visibleQuote: false }).length;
    const body = 'y'.repeat(65_536 - lineOverhead - 500);
    expect(encodeAnchorComment(body, meta, { visibleQuote: false }).length).toBeLessThanOrEqual(65_536);
    expect(commentTooLong(start(true, { body, quote: long }))).toBe(true);
    expect(commentTooLong(start(true, { body: 'y'.repeat(100), quote: long }))).toBe(false);
  });

  test('H1: a short comment on a 1,000-character CJK quote in a long CJK path is not too long, and is sent with its anchor', async () => {
    const path = `docs/${'文档'.repeat(300)}.md`;
    const cjk = { exact: '日本語'.repeat(333) + '本', prefix: '語'.repeat(32), suffix: '言'.repeat(32) };
    expect(commentTooLong(start(false, { path, quote: cjk, body: 'Short' }))).toBe(false);
    const { gw, calls } = gateway({ addDraftThread: () => draft });
    expect((await startComment(gw, PR, start(false, { path, quote: cjk, body: 'Short' }))).ok).toBe(true);
    const sent = (calls[0] as OpRequest<'addDraftThread'>).vars.body;
    expect(parseReviewMdMeta(sent, path)).toMatchObject({ kind: 'anchor', meta: { path, quote: cjk } });
  });
});

describe('ensurePendingReview', () => {
  test('adopts existing pending review instead of creating one', async () => {
    const { gw, calls } = gateway({ getPendingReview: () => ok<'getPendingReview'>({ reviewId: 'R9', commitOid: BLOB, draftCount: 2 }) });
    expect(await ensurePendingReview(gw, PR, HEAD)).toEqual({ ok: true, data: { reviewId: 'R9', commitOid: BLOB, adopted: true } });
    expect(calls.map((c) => c.op)).toEqual(['getPendingReview']);
  });

  test('creates one against the viewed head when none exists', async () => {
    const { gw, calls } = gateway({
      getPendingReview: () => ok<'getPendingReview'>(null),
      createPendingReview: () => ok<'createPendingReview'>({ reviewId: 'R2' }),
    });
    expect(await ensurePendingReview(gw, PR, HEAD)).toEqual({ ok: true, data: { reviewId: 'R2', commitOid: HEAD, adopted: false } });
    expect((calls[1] as OpRequest<'createPendingReview'>).vars).toEqual({ commitOid: HEAD });
  });

  test('conflict on create re-queries once and adopts', async () => {
    const { gw, calls } = gateway({
      getPendingReview: (_r, n) => ok<'getPendingReview'>(n === 1 ? null : { reviewId: 'R7', commitOid: BLOB, draftCount: 0 }),
      createPendingReview: () => err('conflict'),
    });
    expect(await ensurePendingReview(gw, PR, HEAD)).toEqual({ ok: true, data: { reviewId: 'R7', commitOid: BLOB, adopted: true } });
    expect(calls.map((c) => c.op)).toEqual(['getPendingReview', 'createPendingReview', 'getPendingReview']);
  });

  test('a scope change during create prevents the conflict re-read', async () => {
    let current = true;
    const { gw, calls } = gateway({
      getPendingReview: () => ok<'getPendingReview'>(null),
      createPendingReview: () => { current = false; return err('conflict'); },
    });
    expect(await ensurePendingReview(gw, PR, HEAD, () => current)).toEqual(err('conflict'));
    expect(calls.map((c) => c.op)).toEqual(['getPendingReview', 'createPendingReview']);
  });

  test('conflict with nothing found, and other errors, are returned', async () => {
    const a = gateway({ getPendingReview: () => ok<'getPendingReview'>(null), createPendingReview: () => err('conflict') });
    expect(await ensurePendingReview(a.gw, PR, HEAD)).toEqual({ ok: false, error: { code: 'conflict', message: 'x' } });
    expect(a.calls).toHaveLength(3);
    const b = gateway({ getPendingReview: () => err('unauthorized') });
    expect((await ensurePendingReview(b.gw, PR, HEAD)).ok).toBe(false);
  });

  const NEWER = 'b'.repeat(40);
  const info = (headOid: string) => ok<'getPullRequest'>({ headOid } as OpData['getPullRequest']);

  test('F-15: when the pull request moved on, the review starts on its current head and says so', async () => {
    const { gw, calls } = gateway({
      getPendingReview: () => ok<'getPendingReview'>(null),
      createPendingReview: (r) => r.vars.commitOid === HEAD ? err('head_moved') : ok<'createPendingReview'>({ reviewId: 'R3' }),
      getPullRequest: () => info(NEWER),
    });
    expect(await ensurePendingReview(gw, PR, HEAD)).toEqual({ ok: true, data: { reviewId: 'R3', commitOid: NEWER, adopted: false, newer: true } });
    expect(calls.map((c) => c.op)).toEqual(['getPendingReview', 'createPendingReview', 'getPullRequest', 'createPendingReview']);
    expect((calls[3] as OpRequest<'createPendingReview'>).vars).toEqual({ commitOid: NEWER });
  });

  test('F-15: head_moved is returned when the head did not change, the read fails, the scope ended, or it moved again', async () => {
    const same = gateway({ getPendingReview: () => ok<'getPendingReview'>(null), createPendingReview: () => err('head_moved'), getPullRequest: () => info(HEAD) });
    expect(await ensurePendingReview(same.gw, PR, HEAD)).toEqual(err('head_moved'));
    expect(same.calls).toHaveLength(3);
    const unread = gateway({ getPendingReview: () => ok<'getPendingReview'>(null), createPendingReview: () => err('head_moved'), getPullRequest: () => err('upstream') });
    expect(await ensurePendingReview(unread.gw, PR, HEAD)).toEqual(err('head_moved'));
    let current = true;
    const ended = gateway({ getPendingReview: () => ok<'getPendingReview'>(null), createPendingReview: () => { current = false; return err('head_moved'); } });
    expect(await ensurePendingReview(ended.gw, PR, HEAD, () => current)).toEqual(err('head_moved'));
    expect(ended.calls).toHaveLength(2);
    const twice = gateway({ getPendingReview: () => ok<'getPendingReview'>(null), createPendingReview: () => err('head_moved'), getPullRequest: () => info(NEWER) });
    expect(await ensurePendingReview(twice.gw, PR, HEAD)).toEqual(err('head_moved'));
    expect(twice.calls.map((c) => c.op)).toEqual(['getPendingReview', 'createPendingReview', 'getPullRequest', 'createPendingReview']);
  });
});

test('replyHint', () => {
  expect(replyHint(true)).toBe('Your reply will be sent with your review');
  expect(replyHint(false)).toBe('Replies post right away');
});

describe('editableText', () => {
  const meta = { v: 1 as const, path: 'docs/spec.md', line: 3, blobSha: BLOB, quote: { ...quote, exact: 'first\n\nlast' } };

  test.each([false, true])('round-trips an anchored comment (visible quote: %s)', (visibleQuote) => {
    const text = '\n  My own words\n> My own quote\n';
    const body = encodeAnchorComment(text, meta, { visibleQuote });
    expect(editableText(body, meta, visibleQuote)).toBe(text);
  });

  test('preserves the closing fence inserted by the encoder so saving keeps the same Markdown', () => {
    const body = encodeAnchorComment('```md\nexample', meta, { visibleQuote: true });
    const text = editableText(body, meta, true);
    expect(text).toBe('```md\nexample\n```');
    expect(encodeAnchorComment(text, meta, { visibleQuote: true })).toBe(body);
  });

  test('returns a body edited on GitHub whole when its quote or trailing marker has changed', () => {
    const body = encodeAnchorComment('words', meta, { visibleQuote: true });
    for (const changed of [
      body.replace('> first', '> other'), body.replace('\n\nwords', '\nwords'),
      `${body}\n`, `${body}\r`, `${body}\nnew line`, body.replace('v1 ', 'v2 '), body.replace('\n<!--', '<!--'),
    ]) {
      expect(editableText(changed, meta, true)).toBe(changed);
    }
  });

  test('H2: a file comment written before the quote was fenced still unwraps', () => {
    const legacy = `> first\n> \n> last\n\nwords\n${encodeAnchorComment('', meta, { visibleQuote: false }).trimStart()}`;
    expect(parseReviewMdMeta(legacy, meta.path)).toMatchObject({ kind: 'anchor' });
    expect(editableText(legacy, meta, true)).toBe('words');
  });

  test('H2: a quote with a bare CR or CRLF round-trips through the editor', () => {
    const crMeta = { ...meta, quote: { ...meta.quote, exact: 'a\rb\r\nc' } };
    const body = encodeAnchorComment('words', crMeta, { visibleQuote: true });
    expect(body.startsWith('> ```\n> a\n> b\n> c\n> ```\n\nwords\n')).toBe(true);
    expect(editableText(body, crMeta, true)).toBe('words');
  });

  test('returns a reply without metadata as is', () => {
    const reply = '> Existing quote\n\nMy reply\n<!-- reviewmd:anchor v1 fake -->';
    expect(editableText(reply, null, true)).toBe(reply);
  });

  test('handles a full 65,536-character body with repeated marker-like lines', () => {
    const options = { visibleQuote: true };
    const budget = 65_536 - encodeAnchorComment('', meta, options).length;
    const line = '<!-- reviewmd:anchor v1 example -->\n';
    const text = line.repeat(Math.ceil(budget / line.length)).slice(0, budget);
    const body = encodeAnchorComment(text, meta, options);
    expect(body).toHaveLength(65_536);
    expect(editableText(body, meta, true)).toBe(text);
  });
});
