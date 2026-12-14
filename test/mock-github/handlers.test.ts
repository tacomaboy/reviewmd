import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { createExecutor } from '../../shared/gateway/execute.ts';
import { WriteLimiter } from '../../shared/gateway/limiter.ts';
import * as Q from '../../shared/gateway/queries.ts';
import type { OpName, OpRequest, PrRef } from '../../shared/gateway/types.ts';
import { MOCK_APP } from './app.ts';
import { BASE_OID, COMMENT_PR, COMMENT_THREAD, FIXTURE_COUNTS, fixturePrs, forProject, HEAD_OID, LIVE_FILE, LONG_THREAD, LONG_THREAD_PR, LONG_THREAD_ROOT, LIVE_PR, LIVE_THREAD, M1_PR, M1_PROJECT_NUMBERS, M1_SPEC, M1_THREAD, MAIN_PR, m1Number, m1ThreadId, PROJECT_COPIES, SUBMIT_APP_PR, SUBMIT_AUTHOR_PR, SUBMIT_FILE, SUBMIT_PR, SUBMIT_THREAD, threadForProject } from './fixtures.ts';
import { commentableHunk, createMockGitHub, type MockGitHubOptions } from './handlers.ts';

const API = 'https://api.github.com';
const WEB = 'https://github.com';
const b64u = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function setup(token: string | null = 'github_pat_mock', appMode = false, options?: MockGitHubOptions) {
  const mock = createMockGitHub(options);
  const exec = createExecutor({
    fetch: (u, i) => mock.handle(new Request(u as string, i)),
    getToken: async () => token,
    apiOrigin: API, userAgent: 'Review-MD/test', limiter: new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 100 }), appMode,
  });
  const call = <N extends OpName>(op: N, vars: OpRequest<N>['vars'], pr: PrRef = MAIN_PR) => exec.call({ op, pr, vars } as OpRequest<N>);
  return { mock, exec, call };
}

describe('mock GitHub: answers what the catalog sends', () => {
  test('reads decode through the real executor', async () => {
    const { call } = setup();
    expect(await call('getViewer', {})).toMatchObject({ ok: true, data: { login: 'octo-e2e' } });
    const pr = await call('getPullRequest', {});
    expect(pr).toMatchObject({ ok: true, data: { state: 'OPEN', headOid: HEAD_OID, isDraft: false } });
    const files = await call('listPrFiles', { page: 1 });
    if (!files.ok) throw new Error('files');
    expect(files.data.files.map((f) => [f.path, f.status])).toEqual([
      ['docs/guide.md', 'modified'], ['docs/spec.md', 'added'], ['docs/old.md', 'removed'], ['src/app.ts', 'modified'],
    ]);
    expect(files.data.nextPage).toBeNull();
    expect(await call('getWriteAccess', {})).toMatchObject({ ok: true, data: { viewerCanEditFiles: true, viewerPermission: 'WRITE', appInstalled: null } });
    expect(await call('getPendingReview', {})).toMatchObject({ ok: true, data: { draftCount: 1 } });
    expect(await call('pollPr', {})).toMatchObject({ ok: true, data: { headOid: HEAD_OID } });
    expect(await call('searchMentionable', { query: 'rev' })).toMatchObject({ ok: true, data: { users: [{ login: 'reviewer-a' }] } });
    expect(await call('renderMarkdown', { text: '<b>x</b>' })).toMatchObject({ ok: true, data: { html: expect.stringContaining('&lt;b&gt;') } });
    expect(await call('resolvePath', { ref: HEAD_OID, path: 'docs/spec.md' })).toMatchObject({ ok: true, data: { kind: 'file' } });
    expect(await call('resolvePath', { ref: HEAD_OID, path: 'docs/nope.md' })).toMatchObject({ ok: true, data: { kind: 'missing' } });
    expect(await call('getImageBlob', { sha: '9'.repeat(40) })).toMatchObject({ ok: true });
  });

  test('compares the fixture base and head, or returns an empty comparison for identical heads', async () => {
    const { call, mock } = setup();
    expect(await call('compareHeads', { fromOid: BASE_OID })).toMatchObject({
      ok: true, data: { status: 'ahead', totalCommits: 1, commits: [{ oid: HEAD_OID, author: 'writer-a' }], files: expect.arrayContaining([{ path: 'src/app.ts', status: 'modified' }]) },
    });
    expect(await call('compareHeads', { fromOid: HEAD_OID })).toEqual({
      ok: true, data: { status: 'identical', totalCommits: 0, commits: [], files: [], filesTruncated: false },
    });
    expect(mock.requests.at(-1)).toEqual({ method: 'GET', path: `/repos/acme/docs/compare/${HEAD_OID}...${HEAD_OID}`, op: 'compareHeads', status: 200 });
  });

  test('POST /__head moves a fixture and supplies its comparison, and DELETE /__requests restores all heads', async () => {
    const { call, mock } = setup();
    const nextHead = 'd'.repeat(40);
    const otherPr = { ...MAIN_PR, number: 2 };
    const otherHead = 'e'.repeat(40);
    const moveHead = (pr: PrRef, headOid: string) => mock.handle(new Request(`${API}/__head`, {
      method: 'POST', body: JSON.stringify({
        ...pr, headOid, commits: [{ sha: headOid, commit: { message: 'Update guide', author: { name: 'Fixture writer' } }, author: null }],
        files: [{ filename: 'docs/guide.md', status: 'modified' }],
      }),
    }));
    expect((await moveHead(MAIN_PR, nextHead)).ok).toBe(true);
    expect(await call('getPullRequest', {})).toMatchObject({ ok: true, data: { headOid: nextHead } });
    expect(await call('pollPr', {})).toMatchObject({ ok: true, data: { headOid: nextHead } });
    expect(await call('compareHeads', { fromOid: HEAD_OID })).toEqual({
      ok: true, data: {
        status: 'ahead', totalCommits: 1, commits: [{ oid: nextHead, author: 'Fixture writer', headline: 'Update guide' }],
        files: [{ path: 'docs/guide.md', status: 'modified' }], filesTruncated: false,
      },
    });
    expect((await moveHead(otherPr, otherHead)).ok).toBe(true);
    expect(await call('getPullRequest', {}, otherPr)).toMatchObject({ ok: true, data: { headOid: otherHead } });
    // DELETE /__head puts one PR back and keeps the request log, which other specs read.
    const logged = mock.requests.length;
    const restore = await mock.handle(new Request(`${API}/__head`, { method: 'DELETE', body: JSON.stringify(otherPr) }));
    expect(restore.ok).toBe(true);
    expect(mock.requests.length).toBeGreaterThanOrEqual(logged);
    expect(await call('getPullRequest', {}, otherPr)).toMatchObject({ ok: true, data: { headOid: HEAD_OID } });
    expect(await call('getPullRequest', {})).toMatchObject({ ok: true, data: { headOid: nextHead } });
    expect((await mock.handle(new Request(`${API}/__head`, { method: 'DELETE', body: '{}' }))).status).toBe(400);
    expect((await mock.handle(new Request(`${API}/__head`, {
      method: 'DELETE', body: JSON.stringify({ owner: 'nobody', repo: 'nothing', number: 1 }),
    }))).status).toBe(404);
    expect((await moveHead(otherPr, otherHead)).ok).toBe(true);
    const reset = await mock.handle(new Request(`${API}/__requests`, { method: 'DELETE' }));
    expect(await reset.json()).toEqual([]);
    expect(mock.requests).toEqual([]);
    expect(await call('getPullRequest', {})).toMatchObject({ ok: true, data: { headOid: HEAD_OID } });
    expect(await call('getPullRequest', {}, otherPr)).toMatchObject({ ok: true, data: { headOid: HEAD_OID } });
    expect(await call('compareHeads', { fromOid: nextHead })).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  test('the submit spec PRs are separate: one thread, an unreviewed source file, and a PR the viewer opened', async () => {
    const { call } = setup();
    const paths = async (pr: PrRef) => {
      const files = await call('listPrFiles', { page: 1 }, pr);
      if (!files.ok) throw new Error('files');
      return files.data.files.map((f) => f.path);
    };
    expect(await paths(SUBMIT_PR)).toEqual([SUBMIT_FILE]);
    expect(await paths(SUBMIT_APP_PR)).toEqual([SUBMIT_FILE, 'src/app.ts']);
    expect(await paths(SUBMIT_AUTHOR_PR)).toEqual([SUBMIT_FILE]);
    expect(await call('getPullRequest', {}, SUBMIT_PR)).toMatchObject({ ok: true, data: { viewerDidAuthor: false, headOid: HEAD_OID } });
    expect(await call('getPullRequest', {}, SUBMIT_AUTHOR_PR)).toMatchObject({ ok: true, data: { viewerDidAuthor: true } });
    for (const pr of [SUBMIT_PR, SUBMIT_APP_PR, SUBMIT_AUTHOR_PR]) {
      expect(await call('getPendingReview', {}, pr)).toMatchObject({ ok: true, data: null });
    }
    const threads = await call('listThreads', { after: null }, SUBMIT_PR);
    if (!threads.ok) throw new Error('threads');
    expect(threads.data.threads.map((t) => [t.id, t.isResolved, t.viewerCanResolve])).toEqual([[SUBMIT_THREAD, false, true]]);
    expect(await call('resolveThread', { threadId: SUBMIT_THREAD }, SUBMIT_PR)).toMatchObject({ ok: true });
    expect(await call('unresolveThread', { threadId: SUBMIT_THREAD }, SUBMIT_PR)).toMatchObject({ ok: true });
  });

  test('the live spec PR is separate: one file, one open thread, and a poll that sees a reply', async () => {
    const { call } = setup();
    const files = await call('listPrFiles', { page: 1 }, LIVE_PR);
    if (!files.ok) throw new Error('files');
    expect(files.data.files.map((f) => f.path)).toEqual([LIVE_FILE]);
    const before = await call('pollPr', {}, LIVE_PR);
    if (!before.ok) throw new Error('poll');
    expect(before.data.headOid).toBe(HEAD_OID);
    expect(before.data.threads.map((t) => [t.id, t.isResolved, t.commentCount])).toEqual([[LIVE_THREAD, false, 1]]);
    expect(await call('replyToThread', { threadId: LIVE_THREAD, body: 'A reply.', expectedPending: false }, LIVE_PR)).toMatchObject({ ok: true });
    const after = await call('pollPr', {}, LIVE_PR);
    if (!after.ok) throw new Error('poll');
    expect(after.data.threads.map((t) => t.commentCount)).toEqual([2]);
  });

  test('file text keeps CRLF in docs/guide.md, and is LF in spec.md', async () => {
    const { call } = setup();
    const guide = await call('getFileText', { ref: HEAD_OID, path: 'docs/guide.md' });
    if (!guide.ok) throw new Error('guide');
    expect(guide.data.text).toContain('\r\n');
    expect(guide.data.text.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    const spec = await call('getFileText', { ref: HEAD_OID, path: 'docs/spec.md' });
    if (!spec.ok) throw new Error('spec');
    expect(spec.data.text.startsWith('---\n')).toBe(true);
    expect(spec.data.text).toContain('```mermaid');
    expect(spec.data.text).toContain('> [!NOTE]');
    expect(spec.data.text).toMatch(/<div[^>]*>/);
    expect(spec.data.text.split('\n').some((l) => l.length > 400)).toBe(true);
    expect(await call('getFileText', { ref: HEAD_OID, path: 'docs/missing.md' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  test('R293: a thread past one read gives its first comment and its latest 100, and counts the replies between', async () => {
    expect(Q.RMD_listThreads).toMatch(/firstComment: comments\(first: 1\)/);
    expect(Q.RMD_listThreads).toMatch(/comments\(last: 100\) \{\s*totalCount/);
    const { call } = setup();
    const r = await call('listThreads', { after: null }, LONG_THREAD_PR);
    if (!r.ok) throw new Error('threads');
    const long = r.data.threads.find((x) => x.id === LONG_THREAD)!;
    expect(long.comments.map((c) => c.body)).toEqual([LONG_THREAD_ROOT, ...Array.from({ length: 100 }, (_, i) => `Reply ${i + 30}`)]);
    expect(long.skippedReplies).toBe(29);
    expect(long.comments[0]!.fullDatabaseId).toMatch(/^[1-9]\d*$/);
    const main = await call('listThreads', { after: null });
    if (!main.ok) throw new Error('main threads');
    for (const t of main.data.threads) expect(t, t.id).not.toHaveProperty('skippedReplies');
  });

  test('threads cover every placement kind, and comment counts per path are known', async () => {
    const { call } = setup();
    const r = await call('listThreads', { after: null });
    if (!r.ok) throw new Error('threads');
    const t = r.data.threads;
    expect(r.data.hasNextPage).toBe(false);
    // F-16: each page says which head its line numbers belong to.
    expect(r.data.headOid).toBe(HEAD_OID);
    const by = (id: string) => t.find((x) => x.id === id)!;
    expect(by('PRRT_line')).toMatchObject({ subjectType: 'LINE', line: 3, startLine: null });
    expect(by('PRRT_multi')).toMatchObject({ subjectType: 'LINE', startLine: 5, line: 7 });
    expect(by('PRRT_anchor').comments[0]!.body).toContain('reviewmd:anchor v1');
    expect(by('PRRT_file_anchor')).toMatchObject({ subjectType: 'FILE', line: null });
    expect(by('PRRT_file_anchor').comments[0]!.body).toContain('reviewmd:anchor v1');
    expect(by('PRRT_file_plain')).toMatchObject({ subjectType: 'FILE' });
    expect(by('PRRT_file_plain').comments[0]!.body).not.toContain('reviewmd:');
    expect(by('PRRT_outdated')).toMatchObject({ isOutdated: true, line: null });
    expect(by('PRRT_resolved')).toMatchObject({ isResolved: true });
    expect(by('PRRT_draft').comments[0]).toMatchObject({ state: 'PENDING' });
    expect(by('PRRT_proposal_ok').comments[0]!.body).toContain('reviewmd:proposal v1');
    expect(by('PRRT_proposal_bad').comments[0]!.body).toContain('reviewmd:proposal v1');
    // inconsistent: same metadata, but the visible diff differs from what the metadata would regenerate
    const diff = (b: string) => /```diff[\s\S]*?```/.exec(b)![0];
    expect(diff(by('PRRT_proposal_bad').comments[0]!.body)).not.toBe(diff(by('PRRT_proposal_ok').comments[0]!.body));
    expect(by('PRRT_first_timer').comments[0]!.association).toBe('FIRST_TIME_CONTRIBUTOR');
    const counts: Record<string, number> = {};
    for (const x of t) counts[x.path] = (counts[x.path] ?? 0) + x.comments.length;
    expect(counts).toEqual(FIXTURE_COUNTS);
  });

  test('writes work against in-memory state: draft, reply, resolve, submit', async () => {
    const { call, mock } = setup();
    // the viewer already has a pending review (it holds the fixture's draft), so a second one is refused
    expect(await call('createPendingReview', { commitOid: HEAD_OID })).toMatchObject({ ok: false, error: { code: 'conflict' } });
    const pending = await call('getPendingReview', {});
    if (!pending.ok || !pending.data) throw new Error('pending');
    const created = { data: { reviewId: pending.data.reviewId } };
    const draft = await call('addDraftThread', { reviewId: created.data.reviewId, path: 'docs/guide.md', body: 'New', subjectType: 'LINE', line: 2 });
    if (!draft.ok) throw new Error(`draft ${JSON.stringify(draft)}`);
    const list = await call('listThreads', { after: null });
    if (!list.ok) throw new Error('list');
    expect(list.data.threads.find((x) => x.id === draft.data.threadId)!.comments[0]).toMatchObject({ body: 'New', state: 'PENDING' });
    expect(await call('updateDraft', { commentId: draft.data.commentId, body: 'Edited' })).toMatchObject({ ok: true });
    expect(await call('resolveThread', { threadId: 'PRRT_line' })).toMatchObject({ ok: true, data: { isResolved: true } });
    expect(await call('unresolveThread', { threadId: 'PRRT_line' })).toMatchObject({ ok: true, data: { isResolved: false } });
    expect(await call('replyToThread', { threadId: 'PRRT_line', body: 'Reply', expectedPending: true })).toMatchObject({ ok: true, data: { state: 'PENDING' } });
    expect(await call('submitReview', { reviewId: created.data.reviewId, event: 'COMMENT', body: '', expectedHeadOid: HEAD_OID })).toMatchObject({ ok: true });
    mock.reset();
    const { commentId } = draft.data;
    expect(await call('updateDraft', { commentId, body: 'Too late' })).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect(await call('deleteDraft', { commentId })).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect(mock.requests.map(({ op }) => op)).toEqual(['node', 'node']);
    const after = await call('listThreads', { after: null });
    if (!after.ok) throw new Error('after');
    expect(after.data.threads.find((x) => x.id === draft.data.threadId)!.comments[0]).toMatchObject({ body: 'Edited', state: 'SUBMITTED' });
  });

  test('anything the catalog would not send is a 404, and every request is recorded', async () => {
    const mock = createMockGitHub();
    const h = { authorization: 'Bearer github_pat_mock', 'content-type': 'application/json' };
    const get = (path: string) => mock.handle(new Request(`${API}${path}`, { headers: h }));
    expect((await get('/repos/acme/docs')).status).toBe(404);
    expect((await get('/search/code?q=x')).status).toBe(404);
    const gql = (body: unknown) => mock.handle(new Request(`${API}/graphql`, { method: 'POST', headers: h, body: JSON.stringify(body) }));
    expect((await gql({ query: 'query RmdSomethingElse { viewer { login } }', variables: {} })).status).toBe(404);
    expect((await gql({ query: 'query { viewer { login } }', variables: {} })).status).toBe(404);
    // right name, but not the text the app sends
    expect((await gql({ query: 'query RmdGetViewer { viewer { login databaseId avatarUrl email } }', variables: {} })).status).toBe(404);
    expect((await gql({ query: Q.RMD_getViewer, variables: {} })).status).toBe(200);
    expect(mock.requests.map((r) => [r.method, r.path, r.op])).toEqual([
      ['GET', '/repos/acme/docs', null], ['GET', '/search/code', null], ['POST', '/graphql', null], ['POST', '/graphql', null],
      ['POST', '/graphql', null], ['POST', '/graphql', 'getViewer'],
    ]);
    mock.reset();
    expect(mock.requests).toEqual([]);
  });

  test('a missing or rejected token is 401 Bad credentials', async () => {
    const mock = createMockGitHub();
    expect((await mock.handle(new Request(`${API}/user`))).status).toBe(401);
    expect((await mock.handle(new Request(`${API}/user`, { headers: { authorization: 'Bearer bad-token' } }))).status).toBe(401);
    const { call } = setup('bad-token');
    expect(await call('getViewer', {})).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
  });
});

// F-13, R263: the mock refuses what GitHub refuses, so a test cannot pass on a write GitHub would turn down. Each refusal
// answers UNPROCESSABLE (GitHub's wording, to be confirmed by the contract run), which the gateway reads as `conflict`.
describe('mock GitHub: refuses what GitHub refuses (F-13)', () => {
  /** A fresh pending review on SUBMIT_PR or SUBMIT_AUTHOR_PR (`docs/review.md`, one hunk: new lines 2 to 5). */
  async function pending(pr: PrRef) {
    const s = setup();
    const created = await s.call('createPendingReview', { commitOid: HEAD_OID }, pr);
    if (!created.ok) throw new Error('create');
    return { ...s, reviewId: created.data.reviewId };
  }
  const refused = { ok: false, error: { code: 'conflict' } };

  test('a line comment outside the diff, or a range that starts outside it, is refused; a file comment is not', async () => {
    const { call, reviewId, mock } = await pending(SUBMIT_PR);
    const line = (vars: { line: number; startLine?: number; path?: string }) =>
      call('addDraftThread', { reviewId, path: vars.path ?? SUBMIT_FILE, body: 'x', subjectType: 'LINE', line: vars.line, ...(vars.startLine ? { startLine: vars.startLine } : {}) }, SUBMIT_PR);
    expect(await line({ line: 1 })).toMatchObject({ ...refused, error: { ...refused.error, message: 'pull_request_review_thread.line must be part of the diff' } });
    expect(await line({ line: 6 })).toMatchObject(refused);
    expect(await line({ line: 5, startLine: 1 })).toMatchObject(refused);
    expect(await line({ line: 2, path: 'docs/other.md' })).toMatchObject(refused);
    expect(mock.requests.filter((r) => r.op === 'addDraftThread').map((r) => r.status)).toEqual([200, 200, 200, 200]);
    // inside the one hunk: a line, and a range
    expect(await line({ line: 2 })).toMatchObject({ ok: true });
    expect(await line({ line: 5, startLine: 3 })).toMatchObject({ ok: true });
    expect(await call('addDraftThread', { reviewId, path: SUBMIT_FILE, body: 'x', subjectType: 'FILE' }, SUBMIT_PR)).toMatchObject({ ok: true });
    const threads = await call('listThreads', { after: null }, SUBMIT_PR);
    if (!threads.ok) throw new Error('threads');
    expect(threads.data.threads.filter((t) => t.comments[0]!.state === 'PENDING')).toHaveLength(3);
  });

  test('which hunk holds a new-side line comes from the hunk headers, as GitHub counts them', () => {
    const patch = ['@@ -1,2 +1,3 @@', ' a', '+b', ' c', '@@ -10 +11 @@', '-x', '+y', '@@ -20,0 +22,2 @@', '+p', '+q', '\\ No newline at end of file'].join('\n');
    expect([0, 1, 2, 3, 4, 10, 11, 12, 21, 22, 23, 24].map((line) => commentableHunk(patch, line)))
      .toEqual([null, 0, 0, 0, null, null, 1, null, null, 2, 2, null]);
    expect(commentableHunk('@@ -1,3 +0,0 @@\n-a\n-b\n-c', 1)).toBeNull(); // a deleted file has no new-side lines
    expect(commentableHunk(undefined, 1)).toBeNull(); // no patch (binary, or too large): no line comments
  });

  test('the author cannot approve, or request changes on, their own pull request; they can comment', async () => {
    // The gateway itself says no first (forbidden, execute.ts), so these go to the mock as raw GraphQL, as a page that got
    // past the gateway's check would send them.
    for (const event of ['APPROVE', 'REQUEST_CHANGES'] as const) {
      const { call, reviewId, mock } = await pending(SUBMIT_AUTHOR_PR);
      expect(await call('submitReview', { reviewId, event, body: 'Looks right', expectedHeadOid: HEAD_OID }, SUBMIT_AUTHOR_PR)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      const res = await mock.handle(new Request(`${API}/graphql`, {
        method: 'POST', headers: { authorization: 'Bearer github_pat_mock', 'content-type': 'application/json' },
        body: JSON.stringify({ query: Q.RMD_submitReview, variables: { reviewId, event, body: 'Looks right' } }),
      }));
      expect(await res.json()).toEqual({ data: null, errors: [{ type: 'UNPROCESSABLE', message: expect.stringMatching(/^Review Can not (approve|request changes on) your own pull request$/) }] });
      expect(mock.reviews(SUBMIT_AUTHOR_PR)).toEqual([]);
    }
    const { call, reviewId, mock } = await pending(SUBMIT_AUTHOR_PR);
    expect(await call('submitReview', { reviewId, event: 'COMMENT', body: 'A note', expectedHeadOid: HEAD_OID }, SUBMIT_AUTHOR_PR)).toMatchObject({ ok: true, data: { state: 'COMMENTED' } });
    expect(mock.reviews(SUBMIT_AUTHOR_PR)).toEqual([{ id: reviewId, event: 'COMMENT', state: 'COMMENTED' }]);
  });

  test('requesting changes needs a summary; approving and commenting do not', async () => {
    for (const body of ['', '  \n\t']) {
      const { call, reviewId, mock } = await pending(SUBMIT_PR);
      expect(await call('submitReview', { reviewId, event: 'REQUEST_CHANGES', body, expectedHeadOid: HEAD_OID }, SUBMIT_PR)).toMatchObject(refused);
      expect(mock.reviews(SUBMIT_PR)).toEqual([]);
      // the review is still pending after a refusal
      expect(await call('getPendingReview', {}, SUBMIT_PR)).toMatchObject({ ok: true, data: { reviewId } });
    }
    const a = await pending(SUBMIT_PR);
    expect(await a.call('submitReview', { reviewId: a.reviewId, event: 'REQUEST_CHANGES', body: 'Please add the upgrade', expectedHeadOid: HEAD_OID }, SUBMIT_PR)).toMatchObject({ ok: true, data: { state: 'CHANGES_REQUESTED' } });
    const b = await pending(SUBMIT_PR);
    expect(await b.call('submitReview', { reviewId: b.reviewId, event: 'APPROVE', body: '', expectedHeadOid: HEAD_OID }, SUBMIT_PR)).toMatchObject({ ok: true, data: { state: 'APPROVED' } });
  });
});

// F-57: the comment, submit and live specs each work on their own browser project's copies.
describe('mock GitHub: one comment, submit and live pull request per browser project (F-57)', () => {
  test('chromium keeps the base names; each other project has its own repository and thread ids', async () => {
    const { call } = setup();
    expect(forProject(COMMENT_PR, 'chromium')).toEqual(COMMENT_PR);
    expect(forProject(LIVE_PR, 'firefox')).toEqual({ ...LIVE_PR, repo: 'live-docs-firefox' });
    expect(threadForProject(SUBMIT_THREAD, 'chromium')).toBe(SUBMIT_THREAD);
    expect(threadForProject(LIVE_THREAD, 'webkit')).toBe(`${LIVE_THREAD}_webkit`);
    expect(() => forProject(LIVE_PR, 'chrome-s8')).toThrow(/chrome-s8/);
    for (const project of PROJECT_COPIES) {
      const pr = forProject(COMMENT_PR, project);
      expect(await call('getPullRequest', {}, pr)).toMatchObject({ ok: true, data: { title: 'Update the review checklist' } });
      const threads = await call('listThreads', { after: null }, pr);
      if (!threads.ok) throw new Error('threads');
      expect(threads.data.threads.map((t) => t.id)).toEqual([threadForProject(COMMENT_THREAD, project)]);
    }
  });

  test('every thread and comment id is unique across the mock', () => {
    const prs = fixturePrs();
    const threads = prs.flatMap((p) => p.threads.map((t) => t.id));
    const comments = prs.flatMap((p) => p.threads.flatMap((t) => t.comments.map((c) => c.id)));
    expect(new Set(threads).size).toBe(threads.length);
    expect(new Set(comments).size).toBe(comments.length);
  });

  test('a review on one project\'s copy leaves the others alone', async () => {
    const { call, mock } = setup();
    const firefox = forProject(SUBMIT_PR, 'firefox');
    const created = await call('createPendingReview', { commitOid: HEAD_OID }, firefox);
    if (!created.ok) throw new Error('create');
    expect(await call('addDraftThread', { reviewId: created.data.reviewId, path: SUBMIT_FILE, body: 'x', subjectType: 'LINE', line: 3 }, firefox)).toMatchObject({ ok: true });
    expect(await call('resolveThread', { threadId: threadForProject(SUBMIT_THREAD, 'firefox') }, firefox)).toMatchObject({ ok: true, data: { isResolved: true } });
    expect(await call('submitReview', { reviewId: created.data.reviewId, event: 'APPROVE', body: '', expectedHeadOid: HEAD_OID }, firefox)).toMatchObject({ ok: true });
    expect(mock.reviews(firefox)).toHaveLength(1);
    for (const project of ['chromium', 'webkit']) {
      const pr = forProject(SUBMIT_PR, project);
      expect(mock.reviews(pr)).toEqual([]);
      expect(await call('getPendingReview', {}, pr)).toMatchObject({ ok: true, data: null });
      const threads = await call('listThreads', { after: null }, pr);
      if (!threads.ok) throw new Error('threads');
      expect(threads.data.threads.map((t) => [t.id, t.isResolved])).toEqual([[threadForProject(SUBMIT_THREAD, project), false]]);
    }
  });
});

describe('mock GitHub: one M1 pull request per browser project, and putting one back', () => {
  const m1 = (number: number): PrRef => ({ ...M1_PR, number });
  const control = (mock: ReturnType<typeof createMockGitHub>, path: string, method: string, body: unknown) =>
    mock.handle(new Request(`${API}${path}`, { method, body: JSON.stringify(body) }));

  test('each project has its own copy with the same content and its own open thread', async () => {
    const { call } = setup();
    expect(Object.values(M1_PROJECT_NUMBERS).sort()).toEqual([1, 2, 3]);
    expect(['chromium', 'firefox', 'webkit'].map((p) => m1Number(p))).toEqual([1, 2, 3]);
    expect(m1Number('chromium', 1)).toBe(4);
    expect(m1Number('webkit', 2)).toBe(9);
    // Every project and repeat pair has a copy of its own; an index with none throws instead of wrapping onto another's (G1).
    const numbers = ['chromium', 'firefox', 'webkit'].flatMap((p) => [0, 1, 2].map((r) => m1Number(p, r)));
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(() => m1Number('chromium', 3)).toThrow(/at most 3 repeats/);
    expect(() => m1Number('webkit', 4)).toThrow(/at most 3 repeats/);
    expect((await call('getPullRequest', {}, m1(9))).ok).toBe(true);
    const files = async (pr: PrRef) => {
      const r = await call('listPrFiles', { page: 1 }, pr);
      if (!r.ok) throw new Error('files');
      return r.data.files;
    };
    const threads = async (pr: PrRef) => {
      const r = await call('listThreads', { after: null }, pr);
      if (!r.ok) throw new Error('threads');
      return r.data.threads;
    };
    const first = await files(m1(1));
    for (const number of [2, 3]) {
      expect(await files(m1(number))).toEqual(first);
      expect((await threads(m1(number))).map((t) => t.id)).toEqual([m1ThreadId(number)]);
    }
    expect(m1ThreadId(1)).toBe(M1_THREAD);
    // Resolving copy 2's thread leaves copy 1's open.
    expect(await call('resolveThread', { threadId: m1ThreadId(2) }, m1(2))).toMatchObject({ ok: true });
    expect((await threads(m1(1)))[0]!.isResolved).toBe(false);
    expect((await threads(m1(2)))[0]!.isResolved).toBe(true);
  });

  test('every request records the pull request it acted on, from the REST path, the GraphQL variables or the mutation\'s id', async () => {
    const { call, mock } = setup();
    const pr = m1(2);
    const key = { owner: 'acme', repo: 'm1-docs', number: 2 };
    const last = () => mock.requests.at(-1)!;
    await call('listPrFiles', { page: 1 }, pr);
    expect(last()).toMatchObject({ op: 'listPrFiles', pr: key });
    await call('getPullRequest', {}, pr);
    expect(mock.requests.filter((r) => r.op === 'getPullRequest').at(-1)).toMatchObject({ pr: key });
    const created = await call('createPendingReview', { commitOid: HEAD_OID }, pr);
    if (!created.ok) throw new Error('create');
    expect(mock.requests.filter((r) => r.op === 'createPendingReview').at(-1)).toMatchObject({ pr: key });
    await call('addDraftThread', { reviewId: created.data.reviewId, path: M1_SPEC, body: 'x', subjectType: 'LINE', line: 5 }, pr);
    expect(mock.requests.filter((r) => r.op === 'addDraftThread').at(-1)).toMatchObject({ pr: key });
    await call('resolveThread', { threadId: m1ThreadId(2) }, pr);
    expect(mock.requests.filter((r) => r.op === 'resolveThread').at(-1)).toMatchObject({ pr: key });
    await call('submitReview', { reviewId: created.data.reviewId, event: 'APPROVE', body: '', expectedHeadOid: HEAD_OID }, pr);
    expect(mock.requests.filter((r) => r.op === 'submitReview').at(-1)).toMatchObject({ pr: key });
    // A repository-level call names no single PR.
    await call('searchMentionable', { query: 'rev' }, pr);
    expect(last().op).toBe('searchMentionable');
    expect(last().pr).toBeUndefined();
  });

  test('submitted reviews are kept per PR with their state, and readable over POST /__reviews', async () => {
    const { call, mock } = setup();
    const pr = m1(3);
    const created = await call('createPendingReview', { commitOid: HEAD_OID }, pr);
    if (!created.ok) throw new Error('create');
    await call('submitReview', { reviewId: created.data.reviewId, event: 'APPROVE', body: '', expectedHeadOid: HEAD_OID }, pr);
    expect(mock.reviews(pr)).toEqual([{ id: created.data.reviewId, event: 'APPROVE', state: 'APPROVED' }]);
    expect(mock.reviews(m1(1))).toEqual([]);
    const res = await control(mock, '/__reviews', 'POST', pr);
    expect(await res.json()).toEqual([{ id: created.data.reviewId, event: 'APPROVE', state: 'APPROVED' }]);
    expect((await control(mock, '/__reviews', 'POST', {})).status).toBe(400);
  });

  test('DELETE /__pr puts one PR\'s threads, comments and reviews back to the fixture, and keeps the request log', async () => {
    const { call, mock } = setup();
    const pr = m1(1);
    const created = await call('createPendingReview', { commitOid: HEAD_OID }, pr);
    if (!created.ok) throw new Error('create');
    await call('addDraftThread', { reviewId: created.data.reviewId, path: M1_SPEC, body: 'x', subjectType: 'LINE', line: 5 }, pr);
    await call('replyToThread', { threadId: M1_THREAD, body: 'y', expectedPending: true }, pr);
    await call('resolveThread', { threadId: M1_THREAD }, pr);
    await call('submitReview', { reviewId: created.data.reviewId, event: 'APPROVE', body: '', expectedHeadOid: HEAD_OID }, pr);
    // A second PR's state is left alone.
    await call('resolveThread', { threadId: m1ThreadId(2) }, m1(2));
    const logged = mock.requests.length;

    const res = await control(mock, '/__pr', 'DELETE', pr);
    expect(res.status).toBe(200);
    expect(mock.requests).toHaveLength(logged);
    const threads = await call('listThreads', { after: null }, pr);
    if (!threads.ok) throw new Error('threads');
    expect(threads.data.threads.map((t) => [t.id, t.isResolved, t.comments.length])).toEqual([[M1_THREAD, false, 1]]);
    expect(await call('getPendingReview', {}, pr)).toMatchObject({ ok: true, data: null });
    expect(mock.reviews(pr)).toEqual([]);
    const other = await call('listThreads', { after: null }, m1(2));
    if (!other.ok) throw new Error('other');
    expect(other.data.threads[0]!.isResolved).toBe(true);
    // A fresh copy: changing the PR again does not reach the fixture the next restore uses.
    await call('resolveThread', { threadId: M1_THREAD }, pr);
    expect(mock.restorePr(pr)).toBe(true);
    const again = await call('listThreads', { after: null }, pr);
    if (!again.ok) throw new Error('again');
    expect(again.data.threads[0]!.isResolved).toBe(false);

    expect((await control(mock, '/__pr', 'DELETE', {})).status).toBe(400);
    expect((await control(mock, '/__pr', 'DELETE', { owner: 'nobody', repo: 'nothing', number: 1 })).status).toBe(404);
  });
});

// F-56: in "your own key" runs the mock knows which key belongs to which owner, so a page that sent one owner's key for
// another owner's pull request fails instead of passing.
describe('mock GitHub: each owner\'s key works only for that owner (F-56)', () => {
  const KEYS = { acme: 'github_pat_11ACMEKEY0_one', outsider: 'github_pat_11OUTSIDERKEY0_two' };
  const OUTSIDER_PR: PrRef = { owner: 'outsider', repo: 'public-docs', number: 1 };
  const unauthorized = { ok: false, error: { code: 'unauthorized' } };

  test('reads go through only with the key saved for the pull request\'s owner', async () => {
    const acme = setup(KEYS.acme, false, { ownerTokens: KEYS });
    expect(await acme.call('getPullRequest', {})).toMatchObject({ ok: true });
    expect(await acme.call('listPrFiles', { page: 1 })).toMatchObject({ ok: true });
    expect(await acme.call('listThreads', { after: null })).toMatchObject({ ok: true });
    expect(await acme.call('getViewer', {})).toMatchObject({ ok: true, data: { login: 'octo-e2e' } });
    expect(await acme.call('getPullRequest', {}, OUTSIDER_PR)).toMatchObject(unauthorized);
    expect(await acme.call('listPrFiles', { page: 1 }, OUTSIDER_PR)).toMatchObject(unauthorized);

    const outsider = setup(KEYS.outsider, false, { ownerTokens: KEYS });
    expect(await outsider.call('getPullRequest', {}, OUTSIDER_PR)).toMatchObject({ ok: true, data: { title: 'A public change' } });
    expect(await outsider.call('getPullRequest', {})).toMatchObject(unauthorized);
    // the owner's name is matched as GitHub does, without regard to case
    expect(await outsider.call('getPullRequest', {}, { ...OUTSIDER_PR, owner: 'Outsider' })).toMatchObject({ ok: true });
  });

  test('a key nobody saved is refused everywhere, even for the signed-in user', async () => {
    const other = setup('github_pat_11SOMEONEELSE0_three', false, { ownerTokens: KEYS });
    expect(await other.call('getViewer', {})).toMatchObject(unauthorized);
    expect(await other.call('getPullRequest', {})).toMatchObject(unauthorized);
    expect(other.mock.requests.map((r) => r.status)).toEqual([401, 401]);
  });

  test('writes are matched to the owner of the review, thread or comment they name', async () => {
    const acme = setup(KEYS.acme, false, { ownerTokens: KEYS });
    const pending = await acme.call('getPendingReview', {});
    if (!pending.ok || !pending.data) throw new Error('pending');
    const { reviewId } = pending.data;
    // The same mock, reached with the other owner's key, as a page that mixed up its keys would.
    const wrong = createExecutor({
      fetch: (u, i) => acme.mock.handle(new Request(u as string, i)), getToken: async () => KEYS.outsider,
      apiOrigin: API, userAgent: 'Review-MD/test', limiter: new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 100 }), appMode: false,
    });
    const before = await acme.call('listThreads', { after: null });
    if (!before.ok) throw new Error('threads');
    expect(await wrong.call({ op: 'addDraftThread', pr: MAIN_PR, vars: { reviewId, path: 'docs/guide.md', body: 'x', subjectType: 'LINE', line: 2 } })).toMatchObject(unauthorized);
    expect(await wrong.call({ op: 'resolveThread', pr: MAIN_PR, vars: { threadId: 'PRRT_line' } })).toMatchObject(unauthorized);
    const after = await acme.call('listThreads', { after: null });
    if (!after.ok) throw new Error('threads');
    expect(after.data.threads).toEqual(before.data.threads);
    expect(await acme.call('addDraftThread', { reviewId, path: 'docs/guide.md', body: 'x', subjectType: 'LINE', line: 2 })).toMatchObject({ ok: true });
  });

  test('without a key map (GitHub mode, and the other unit tests), any key but the refused ones is taken', async () => {
    expect(await setup('github_pat_anything').call('getPullRequest', {}, OUTSIDER_PR)).toMatchObject({ ok: true });
  });
});

describe('mock GitHub: who can see what', () => {
  const OUTSIDER: PrRef = { owner: 'outsider', repo: 'public-docs', number: 1 };
  const PRIVATE: PrRef = { owner: 'secret', repo: 'private-docs', number: 1 };

  test('GitHub sign-in: installed owner is appInstalled true, an owner without the app is false but public stays readable', async () => {
    const { call } = setup('ghu_mocktoken', true);
    expect(await call('getWriteAccess', {})).toMatchObject({ ok: true, data: { appInstalled: true } });
    expect(await call('getWriteAccess', {}, OUTSIDER)).toMatchObject({ ok: true, data: { appInstalled: false, viewerPermission: 'READ', viewerCanEditFiles: false } });
    expect(await call('getPullRequest', {}, OUTSIDER)).toMatchObject({ ok: true });
  });

  test('a private repo is not found for a sign-in whose app is not installed there', async () => {
    const { call } = setup('ghu_mocktoken', true);
    expect(await call('getPullRequest', {}, PRIVATE)).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await call('listPrFiles', { page: 1 }, PRIVATE)).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  test('your own key can read the private repo; scenario PRs exist for the states', async () => {
    const { call } = setup('github_pat_mock');
    expect(await call('getPullRequest', {}, PRIVATE)).toMatchObject({ ok: true });
    expect(await call('getPullRequest', {}, { owner: 'acme', repo: 'docs', number: 3 })).toMatchObject({ ok: true, data: { state: 'MERGED' } });
    expect(await call('getPullRequest', {}, { owner: 'acme', repo: 'locked', number: 1 })).toMatchObject({ ok: true, data: { locked: true } });
    const none = await call('listPrFiles', { page: 1 }, { owner: 'acme', repo: 'docs', number: 2 });
    if (!none.ok) throw new Error('none');
    expect(none.data.files.map((f) => f.path)).toEqual(['src/app.ts', 'docs/old.md']);
    expect(await call('getPullRequest', {}, { owner: 'acme', repo: 'docs', number: 99 })).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });
});

describe('mock GitHub: sign-in pages', () => {
  const authorize = (state: string, challenge: string, over: Record<string, string> = {}) => {
    const u = new URL(`${WEB}/login/oauth/authorize`);
    const p = { client_id: MOCK_APP.clientId, redirect_uri: 'http://localhost:5273/api/auth/callback', state, code_challenge: challenge, code_challenge_method: 'S256', ...over };
    for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
    return u.toString();
  };
  const exchange = (mock: ReturnType<typeof createMockGitHub>, params: Record<string, string>) =>
    mock.handle(new Request(`${WEB}/login/oauth/access_token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(params),
    }));

  test('authorize redirects back with the state it was given; the token exchange checks the PKCE verifier', async () => {
    const mock = createMockGitHub();
    const verifier = 'v'.repeat(43);
    const challenge = b64u(createHash('sha256').update(verifier).digest());
    const res = await mock.handle(new Request(authorize('state-123', challenge), { redirect: 'manual' }));
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location')!);
    expect(`${loc.origin}${loc.pathname}`).toBe('http://localhost:5273/api/auth/callback');
    expect(loc.searchParams.get('state')).toBe('state-123');
    const code = loc.searchParams.get('code')!;
    const base = { client_id: MOCK_APP.clientId, client_secret: MOCK_APP.clientSecret, redirect_uri: 'http://localhost:5273/api/auth/callback' };

    const wrong = await exchange(mock, { ...base, code, code_verifier: 'x'.repeat(43) });
    expect(await wrong.json()).toMatchObject({ error: 'bad_verification_code' });
    // a code is spent by any attempt
    const again = await exchange(mock, { ...base, code, code_verifier: verifier });
    expect(await again.json()).toMatchObject({ error: 'bad_verification_code' });

    const res2 = await mock.handle(new Request(authorize('s2', challenge), { redirect: 'manual' }));
    const code2 = new URL(res2.headers.get('location')!).searchParams.get('code')!;
    const good = await (await exchange(mock, { ...base, code: code2, code_verifier: verifier })).json() as Record<string, unknown>;
    expect(good).toMatchObject({ token_type: 'bearer', expires_in: 28800 });
    expect(String(good['access_token'])).toMatch(/^ghu_/);
    const user = await mock.handle(new Request(`${API}/user`, { headers: { authorization: `Bearer ${String(good['access_token'])}` } }));
    expect(await user.json()).toMatchObject({ login: 'octo-e2e', id: 4242 });

    // the refresh token works once
    const refresh = await (await exchange(mock, { client_id: MOCK_APP.clientId, client_secret: MOCK_APP.clientSecret, grant_type: 'refresh_token', refresh_token: String(good['refresh_token']) })).json();
    expect(refresh).toMatchObject({ token_type: 'bearer' });
    const reused = await (await exchange(mock, { client_id: MOCK_APP.clientId, client_secret: MOCK_APP.clientSecret, grant_type: 'refresh_token', refresh_token: String(good['refresh_token']) })).json();
    expect(reused).toMatchObject({ error: 'bad_refresh_token' });
  });

  test('a wrong client id, a wrong secret or an unknown redirect is refused', async () => {
    const mock = createMockGitHub();
    expect((await mock.handle(new Request(authorize('s', 'c', { client_id: 'other' }), { redirect: 'manual' }))).status).toBe(404);
    expect((await mock.handle(new Request(authorize('s', 'c', { redirect_uri: 'https://evil.example/cb' }), { redirect: 'manual' }))).status).toBe(404);
    const bad = await exchange(mock, { client_id: MOCK_APP.clientId, client_secret: 'nope', code: 'x', code_verifier: 'y' });
    expect(await bad.json()).toMatchObject({ error: 'incorrect_client_credentials' });
  });

  test('revoking a token or grant is accepted; revoked tokens stop working', async () => {
    const mock = createMockGitHub();
    const del = await mock.handle(new Request(`${API}/applications/${MOCK_APP.clientId}/token`, {
      method: 'DELETE', headers: { authorization: `Basic ${btoa(`${MOCK_APP.clientId}:${MOCK_APP.clientSecret}`)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ access_token: 'ghu_whatever' }),
    }));
    expect(del.status).toBe(204);
    const unauth = await mock.handle(new Request(`${API}/applications/${MOCK_APP.clientId}/grant`, { method: 'DELETE', body: '{}' }));
    expect(unauth.status).toBe(401);
  });
});

describe('the mock is test-only', () => {
  const ROOTS = ['src', 'worker', 'vault', 'shared'];
  function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist') continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (/\.(ts|tsx|mjs|js)$/.test(name)) out.push(p);
    }
    return out;
  }
  test('nothing the app, Worker, vault or shared code ships imports test/mock-github', () => {
    const offenders = ROOTS.flatMap((r) => walk(r)).filter((f) => /test\/mock-github|mock-github\//.test(readFileSync(f, 'utf8')) && !/\.test\.tsx?$/.test(f));
    expect(offenders).toEqual([]);
  });

  test('listPrFiles follows the Link header across pages (101 files: 100, then 1)', async () => {
    const { call } = setup();
    const big = { owner: 'acme', repo: 'big', number: 1 };
    const first = await call('listPrFiles', { page: 1 }, big);
    if (!first.ok) throw new Error('page 1');
    expect(first.data.files).toHaveLength(100);
    expect(first.data.nextPage).toBe(2);
    const second = await call('listPrFiles', { page: 2 }, big);
    if (!second.ok) throw new Error('page 2');
    expect(second.data.files).toHaveLength(1);
    expect(second.data.nextPage).toBeNull();
  });

  test('comments written through the mock come back HTML-escaped, like GitHub', async () => {
    const { call } = setup();
    const created = await call('createPendingReview', { commitOid: HEAD_OID });
    const reviewId = created.ok ? created.data.reviewId : (await call('getPendingReview', {}) as { ok: true; data: { reviewId: string } }).data.reviewId;
    const draft = await call('addDraftThread', { reviewId, path: 'docs/guide.md', body: 'a <b>&</b> c', subjectType: 'LINE', line: 2 });
    if (!draft.ok) throw new Error('draft');
    await call('updateDraft', { commentId: draft.data.commentId, body: 'x <i>y</i>' });
    const threads = await call('listThreads', { after: null });
    if (!threads.ok) throw new Error('threads');
    const html = threads.data.threads.flatMap((t) => t.comments).find((c) => c.id === draft.data.commentId)!.bodyHtml;
    expect(html).toBe('<p>x &lt;i&gt;y&lt;/i&gt;</p>');
  });
});
