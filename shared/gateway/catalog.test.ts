import { describe, expect, test } from 'vitest';
import { CATALOG, validateRequest } from './catalog';
import type { OpName } from './types';

const PR = { owner: 'acme', repo: 'docs', number: 7 };
const SHA = 'a'.repeat(40);
const ID = 'PRRT_kwDOABCDEF';

function req(op: string, vars: unknown, pr: unknown = PR) {
  return validateRequest({ op, pr, vars });
}

describe('validateRequest: envelope', () => {
  test('accepts a well-formed request and returns it typed', () => {
    const r = req('getFileText', { ref: SHA, path: 'docs/a.md' });
    expect(r).toEqual({ ok: true, req: { op: 'getFileText', pr: PR, vars: { ref: SHA, path: 'docs/a.md' } } });
  });

  test.each([
    ['not an object', 'nope'],
    ['null', null],
    ['an array', []],
    ['unknown op', { op: 'deleteRepo', pr: PR, vars: {} }],
    ['inherited op name', { op: 'constructor', pr: PR, vars: {} }],
    ['__proto__ op', { op: '__proto__', pr: PR, vars: {} }],
    ['missing vars', { op: 'getViewer', pr: PR }],
    ['missing pr', { op: 'getViewer', vars: {} }],
    ['extra top-level key', { op: 'getViewer', pr: PR, vars: {}, query: '{ viewer { login } }' }],
    ['extra pr key', { op: 'getViewer', pr: { ...PR, ref: 'x' }, vars: {} }],
  ])('rejects %s', (_n, x) => {
    expect(validateRequest(x).ok).toBe(false);
  });

  test.each([
    ['owner starting with a hyphen', { ...PR, owner: '-acme' }],
    ['owner with a dot', { ...PR, owner: 'ac.me' }],
    ['owner that is too long', { ...PR, owner: 'a'.repeat(40) }],
    ['empty owner', { ...PR, owner: '' }],
    ['repo with a slash', { ...PR, repo: 'a/b' }],
    ['repo that is too long', { ...PR, repo: 'a'.repeat(101) }],
    ['empty repo', { ...PR, repo: '' }],
    ['number zero', { ...PR, number: 0 }],
    ['negative number', { ...PR, number: -3 }],
    ['fractional number', { ...PR, number: 1.5 }],
    ['string number', { ...PR, number: '7' }],
    ['unsafe integer', { ...PR, number: 2 ** 53 }],
  ])('rejects a PR ref with %s', (_n, pr) => {
    expect(req('getViewer', {}, pr).ok).toBe(false);
  });

  test('accepts the longest legal owner and repo', () => {
    expect(req('getViewer', {}, { owner: 'a'.repeat(39), repo: 'r'.repeat(100), number: 1 }).ok).toBe(true);
    expect(req('getViewer', {}, { owner: 'a', repo: '.github', number: 1 }).ok).toBe(true);
  });
});

describe('paths', () => {
  test.each(['../x.md', 'a/../b.md', 'a/..', '..', '/etc/passwd', 'a\\b.md', 'a\0b.md', 'a%2e%2e/b.md', 'a%2Fb.md', '', 'a//b.md', 'a/./b.md', 'a/'])(
    'getFileText rejects path %j',
    (path) => {
      expect(req('getFileText', { ref: SHA, path }).ok).toBe(false);
      expect(req('resolvePath', { ref: SHA, path }).ok).toBe(false);
    },
  );

  test('accepts ordinary and unusual-but-legal paths', () => {
    for (const path of ['README.md', 'docs/dir with space/Ünï.md', 'a..b/c.md', '.github/x.md']) {
      expect(req('resolvePath', { ref: SHA, path }).ok).toBe(true);
    }
  });
});

// One row per op: vars that must pass, and vars that must each fail.
const TABLE: Record<OpName, { good: unknown[]; bad: unknown[] }> = {
  getViewer: { good: [{}], bad: [{ x: 1 }, null, 'x', []] },
  getPullRequest: { good: [{}], bad: [{ x: 1 }] },
  pollPr: { good: [{}], bad: [{ x: 1 }] },
  getPendingReview: { good: [{}], bad: [{ x: 1 }] },
  getWriteAccess: { good: [{}], bad: [{ x: 1 }] },
  listPrFiles: { good: [{ page: 1 }, { page: 30 }], bad: [{}, { page: 0 }, { page: 31 }, { page: 1.5 }, { page: '1' }, { page: 1, x: 1 }] },
  compareHeads: { good: [{ fromOid: SHA }, { fromOid: SHA.toUpperCase() }], bad: [{}, { fromOid: 'main' }, { fromOid: SHA.slice(1) }, { fromOid: SHA, toOid: SHA }] },
  getFileText: {
    good: [{ ref: SHA, path: 'a.md' }],
    bad: [{ ref: SHA }, { path: 'a.md' }, { ref: 'main', path: 'a.md' }, { ref: SHA.slice(1), path: 'a.md' }, { ref: SHA, path: 'a.md', x: 1 }, { ref: 5, path: 'a.md' }],
  },
  getImageBlob: { good: [{ sha: SHA }], bad: [{}, { sha: 'zz' }, { sha: SHA + 'a' }, { sha: SHA, x: 1 }] },
  resolvePath: {
    good: [{ ref: SHA, path: 'a/b.png' }],
    bad: [{}, { path: 'a/b.png' }, { ref: 'main', path: 'a/b.png' }, { ref: SHA.slice(1), path: 'a/b.png' }, { ref: SHA, path: '../a' }, { ref: SHA, path: 'a', x: 1 }],
  },
  renderMarkdown: {
    good: [{ text: '![x](https://example.com/a.png)' }, { text: 'a'.repeat(65_536) }],
    bad: [{}, { text: '' }, { text: 'a'.repeat(65_537) }, { text: 5 }, { text: 'a', mode: 'markdown' }],
  },
  listThreads: { good: [{ after: null }, { after: 'Y3Vyc29yOnYyOpHOAAAA' }, {}], bad: [{ after: 5 }, { after: 'a b' }, { after: '' }, { after: null, x: 1 }] },
  createPendingReview: { good: [{ commitOid: SHA }], bad: [{}, { commitOid: 'HEAD' }, { commitOid: SHA, x: 1 }] },
  addDraftThread: {
    good: [
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: 'hi', subjectType: 'LINE', line: 3 },
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: 'hi', subjectType: 'LINE', line: 3, startLine: 2 },
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: 'hi', subjectType: 'LINE', line: 3, startLine: 3 },
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: 'hi', subjectType: 'FILE' },
    ],
    bad: [
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: 'hi', subjectType: 'LINE' }, // LINE needs line
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: 'hi', subjectType: 'LINE', line: 0 },
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: 'hi', subjectType: 'LINE', line: 3, startLine: 4 }, // start after end
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: 'hi', subjectType: 'LINE', startLine: 2 },
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: 'hi', subjectType: 'FILE', line: 3 },
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: 'hi', subjectType: 'FILE', startLine: 3 },
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: '', subjectType: 'FILE' },
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: 'a'.repeat(65_537), subjectType: 'FILE' },
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: 'hi', subjectType: 'HUNK' },
      { reviewId: 'PRR kwDOA', path: 'a.md', body: 'hi', subjectType: 'FILE' },
      { reviewId: 'PRR_kwDOA', path: '../a.md', body: 'hi', subjectType: 'FILE' },
      { reviewId: 'PRR_kwDOA', path: 'a.md', body: 'hi', subjectType: 'FILE', side: 'LEFT' },
    ],
  },
  replyToThread: {
    good: [{ threadId: ID, body: 'x', expectedPending: true }, { threadId: ID, body: 'x', expectedPending: false }],
    bad: [
      { threadId: ID, body: 'x' }, { threadId: ID, body: 'x', expectedPending: 'false' },
      { threadId: ID, expectedPending: true }, { threadId: ID, body: '', expectedPending: false },
      { threadId: '', body: 'x', expectedPending: true }, { threadId: ID, body: 'x', expectedPending: true, y: 1 },
    ],
  },
  updateDraft: { good: [{ commentId: 'PRRC_kwDOA', body: 'x' }], bad: [{ commentId: 'PRRC_kwDOA' }, { commentId: 'PRRC_kwDOA', body: 'a'.repeat(65_537) }] },
  deleteDraft: { good: [{ commentId: 'PRRC_kwDOA' }], bad: [{}, { commentId: 'a'.repeat(300) }, { commentId: 'PRRC_kwDOA', x: 1 }] },
  submitReview: {
    good: [
      { reviewId: 'PRR_kwDOA', event: 'COMMENT', body: '', expectedHeadOid: SHA },
      { reviewId: 'PRR_kwDOA', event: 'APPROVE', body: 'ok', expectedHeadOid: SHA },
      { reviewId: 'PRR_kwDOA', event: 'REQUEST_CHANGES', body: 'no', expectedHeadOid: SHA },
    ],
    bad: [
      { reviewId: 'PRR_kwDOA', event: 'DISMISS', body: '', expectedHeadOid: SHA },
      { reviewId: 'PRR_kwDOA', event: 'COMMENT', body: '' },
      { reviewId: 'PRR_kwDOA', event: 'COMMENT', body: '', expectedHeadOid: 'main' },
      { reviewId: 'PRR_kwDOA', event: 'COMMENT', body: 'a'.repeat(65_537), expectedHeadOid: SHA },
    ],
  },
  discardReview: { good: [{ reviewId: 'PRR_kwDOA' }], bad: [{}, { reviewId: 5 }] },
  resolveThread: { good: [{ threadId: ID }], bad: [{}, { threadId: ID, x: 1 }] },
  unresolveThread: { good: [{ threadId: ID }], bad: [{}, { threadId: 'a b' }] },
  searchMentionable: { good: [{ query: 'oct' }, { query: 'a'.repeat(39) }], bad: [{}, { query: 'a'.repeat(40) }, { query: 5 }, { query: 'a', x: 1 }] },
};

describe('per-op vars validation', () => {
  test('the table covers every op in the catalog', () => {
    expect(Object.keys(TABLE).sort()).toEqual(Object.keys(CATALOG).sort());
  });

  for (const op of Object.keys(TABLE) as OpName[]) {
    test(`${op}: good vars pass, bad vars fail`, () => {
      for (const v of TABLE[op].good) expect(req(op, v), JSON.stringify(v)).toMatchObject({ ok: true });
      for (const v of TABLE[op].bad) expect(req(op, v), JSON.stringify(v)).toMatchObject({ ok: false });
    });
  }

  test('rejection messages are short plain sentences that never echo the input', () => {
    const r = req('getFileText', { ref: SHA, path: '../secret-<script>' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).not.toContain('secret');
      expect(r.message.length).toBeLessThan(120);
    }
  });

  test('normalizes a missing listThreads cursor to null', () => {
    expect(req('listThreads', {})).toMatchObject({ ok: true, req: { vars: { after: null } } });
  });
});

describe('CATALOG flags', () => {
  const WRITES = ['createPendingReview', 'addDraftThread', 'replyToThread', 'updateDraft', 'deleteDraft', 'submitReview', 'discardReview', 'resolveThread', 'unresolveThread'];
  const STREAM = ['getFileText', 'getImageBlob', 'listPrFiles', 'listThreads', 'pollPr', 'renderMarkdown', 'searchMentionable'];
  const BIND = ['compareHeads', 'getFileText', 'resolvePath', 'createPendingReview', 'addDraftThread', 'submitReview'];

  test('compareHeads is bound, read-only REST and returns decoded data', () => {
    expect(CATALOG.compareHeads).toMatchObject({ bind: true, write: false, gql: false, stream: false });
  });

  test('write flags', () => {
    for (const op of Object.keys(CATALOG) as OpName[]) expect(CATALOG[op].write, op).toBe(WRITES.includes(op));
  });
  test('stream flags', () => {
    for (const op of Object.keys(CATALOG) as OpName[]) expect(CATALOG[op].stream, op).toBe(STREAM.includes(op));
  });
  test('bind flags', () => {
    for (const op of Object.keys(CATALOG) as OpName[]) expect(CATALOG[op].bind, op).toBe(BIND.includes(op));
  });
  test('no write op streams', () => {
    for (const op of Object.keys(CATALOG) as OpName[]) expect(CATALOG[op].write && CATALOG[op].stream).toBe(false);
  });
});
