// S1, S2, S6 (spec §10) and F-13: how pending reviews, replies, anchoring, suggestions and refusals behave on real GitHub.
// Each test asserts the HYPOTHESIS; the observed behaviour is recorded in docs/spikes/2026-12-spike-results.md.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { HAS_ORG, ORG, OWNER_ANY } from './env';
import {
  discardPendingReviews, gql, makeExecutor, must, runCleanups, seedThread, throwawayPr, trackReviewer, pushInsertAtTop, type Throwaway,
} from './harness';
import { commentableHunk } from '../test/mock-github/handlers';

describe.skipIf(!HAS_ORG)('review mechanics (S1, S2, S6)', () => {
  let t: Throwaway;
  const ex = () => makeExecutor(OWNER_ANY!);

  beforeAll(async () => { t = await throwawayPr(ORG!, 'rmd-org'); });
  afterEach(discardPendingReviews);
  afterAll(runCleanups);

  test('S1 reply with no pending review posts immediately', async () => {
    const e = ex();
    const { threadId } = await seedThread(e, t.pr);
    const reply = await must(e, { op: 'replyToThread', pr: t.pr, vars: { threadId, body: 'S1 immediate reply', expectedPending: false } });
    expect(reply.state).toBe('SUBMITTED');
  });

  test('S1 reply via addPullRequestReviewThreadReply without review id joins existing pending review', async () => {
    const e = ex();
    const { threadId } = await seedThread(e, t.pr);
    const info = await must(e, { op: 'getPullRequest', pr: t.pr, vars: {} });
    trackReviewer(e, t.pr);
    await must(e, { op: 'createPendingReview', pr: t.pr, vars: { commitOid: info.headOid } });
    const reply = await must(e, { op: 'replyToThread', pr: t.pr, vars: { threadId, body: 'S1 pending reply', expectedPending: true } });
    expect(reply.state).toBe('PENDING');
  });

  test('S2 thread added to pending review after head moves anchors to review.commit line numbers', async () => {
    const e = ex();
    trackReviewer(e, t.pr);
    const before = await must(e, { op: 'getPullRequest', pr: t.pr, vars: {} });
    const { reviewId } = await must(e, { op: 'createPendingReview', pr: t.pr, vars: { commitOid: before.headOid } });
    const movedTo = await pushInsertAtTop(t, 3);
    expect(movedTo).not.toBe(before.headOid);
    // Line 3 of docs/spec.md at the review's commit. If GitHub used the new head, line 3 would be an inserted line.
    const added = await must(e, { op: 'addDraftThread', pr: t.pr, vars: { reviewId, path: 'docs/spec.md', body: 'S2 anchor', subjectType: 'LINE', line: 3 } });
    const q = await gql(OWNER_ANY!, `query($id: ID!) { node(id: $id) { ... on PullRequestReviewThread { line originalLine isOutdated
      comments(first: 1) { nodes { commit { oid } originalCommit { oid } } } } } }`, { id: added.threadId });
    expect(q.errors).toBeNull();
    const thread = q.data.node;
    const c = thread.comments.nodes[0];
    expect(c.originalCommit.oid).toBe(before.headOid);
    expect(thread.originalLine).toBe(3);
  });

  test('S6 four-backtick suggestion fence renders as applicable suggestion in body_html', async () => {
    const e = ex();
    trackReviewer(e, t.pr);
    const info = await must(e, { op: 'getPullRequest', pr: t.pr, vars: {} });
    const { reviewId } = await must(e, { op: 'createPendingReview', pr: t.pr, vars: { commitOid: info.headOid } });
    const body = '````suggestion\nA line with a code fence:\n```js\nconst x = 1;\n```\n````';
    await must(e, { op: 'addDraftThread', pr: t.pr, vars: { reviewId, path: 'docs/spec.md', body, subjectType: 'LINE', line: 3 } });
    const threads = await must(e, { op: 'listThreads', pr: t.pr, vars: { after: null } });
    const mine = threads.threads.flatMap((th) => th.comments).find((c) => c.body === body);
    expect(mine, 'the draft comment should be listed').toBeTruthy();
    // Record the actual marker found in docs/spikes if this assertion needs to change.
    expect(mine!.bodyHtml).toContain('js-suggested-changes');
  });

  // F-13 (R263): the mock (test/mock-github/handlers.ts) refuses a line comment off the diff with these words. The page
  // offers a file comment on `invalid` or `conflict`; if GitHub answers otherwise, record it and change the mock to match.
  test('F-13 a line comment off the diff is refused, as the mock refuses it', async () => {
    const e = ex();
    trackReviewer(e, t.pr);
    const info = await must(e, { op: 'getPullRequest', pr: t.pr, vars: {} });
    const files = await must(e, { op: 'listPrFiles', pr: t.pr, vars: { page: 1 } });
    const patch = files.files.find((f) => f.path === 'docs/spec.md')?.patch ?? undefined;
    const text = await must(e, { op: 'getFileText', pr: t.pr, vars: { ref: info.headOid, path: 'docs/spec.md' } });
    const count = text.text.split('\n').length;
    const off = Array.from({ length: count }, (_, i) => i + 1).find((line) => commentableHunk(patch, line) === null);
    expect(off, 'docs/spec.md should have a line outside the throwaway change; seed a longer file').toBeDefined();
    const { reviewId } = await must(e, { op: 'createPendingReview', pr: t.pr, vars: { commitOid: info.headOid } });
    const refused = await e.call({ op: 'addDraftThread', pr: t.pr, vars: { reviewId, path: 'docs/spec.md', body: 'F-13 off the diff', subjectType: 'LINE', line: off! } });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(['conflict', 'invalid']).toContain(refused.error.code);
    expect(refused.error.message).toBe('pull_request_review_thread.line must be part of the diff');
  });
});
