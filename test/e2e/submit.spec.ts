/// <reference lib="dom" />
import { expect, test, type Cookie, type Page } from '@playwright/test';
import type { OpName, OpRequest, OpResult, PrRef } from '../../shared/gateway/types.ts';
import { MOCK_GITHUB_ORIGIN, MOCK_VIEWER } from '../mock-github/app.ts';
import {
  forProject, HEAD_OID, SUBMIT_APP_PR as BASE_APP_PR, SUBMIT_AUTHOR_PR as BASE_AUTHOR_PR, SUBMIT_FILE, SUBMIT_PR as BASE_PR, SUBMIT_THREAD as BASE_THREAD,
  threadForProject,
} from '../mock-github/fixtures.ts';
import { serveBuilt, signIn } from './built-app';
import { E2E_APP_ORIGIN } from './origins';

const GATEWAY_URL = `${E2E_APP_ORIGIN}/api/gh/op`;
// The Worker serves an op only for the account the caller names (X-RMD-Uid, F-6): the mock's signed-in user.
const GATEWAY_HEADERS = { Origin: E2E_APP_ORIGIN, 'X-ReviewMD': '1', 'X-RMD-Uid': String(MOCK_VIEWER.id) };
const NEW_HEAD = 'f'.repeat(40);
const DOC_TEXT = 'The notes list every change.';
// F-57: this browser project's own copies of the pull requests (set in beforeAll; a worker runs one project).
let SUBMIT_PR: PrRef = BASE_PR;
let SUBMIT_APP_PR: PrRef = BASE_APP_PR;
let SUBMIT_AUTHOR_PR: PrRef = BASE_AUTHOR_PR;
let SUBMIT_THREAD = BASE_THREAD;
let ALL_PRS: PrRef[] = [];

/** Every gateway call the page sends, in order. */
function watch(page: Page) {
  const calls: OpRequest[] = [];
  page.on('request', (request) => {
    if (request.url() !== GATEWAY_URL || request.method() !== 'POST') return;
    calls.push(request.postDataJSON() as OpRequest);
  });
  return (op: OpName) => calls.filter((c) => c.op === op);
}

async function api<N extends OpName>(page: Page, op: N, pr: PrRef, vars: OpRequest<N>['vars']): Promise<OpResult<N>> {
  const response = await page.request.post(GATEWAY_URL, { headers: GATEWAY_HEADERS, data: { op, pr, vars } });
  return await response.json() as OpResult<N>;
}

async function openFile(page: Page, pr: PrRef) {
  await page.goto(`/#/${pr.owner}/${pr.repo}/pull/${pr.number}?file=${encodeURIComponent(SUBMIT_FILE)}`);
  await expect(page.locator('[data-role="who"]')).toContainText('Signed in as octo-e2e');
  await expect(page.locator('[data-role="doc-body"]').getByText(DOC_TEXT)).toBeVisible();
}

/** The header button, and the panel it opens. The panel's own Submit button shares the header button's name. */
function submitUi(page: Page) {
  return {
    opener: page.locator('.rmd-submit > button').first(),
    panel: page.getByRole('dialog', { name: 'Submit review' }),
    announcement: page.getByRole('status').filter({ hasText: /^Your / }),
  };
}

test.describe.configure({ mode: 'serial' });

// Sign in once for the whole file (see comment.spec.ts: the app limits sign-ins a minute per address).
let session: Cookie[] = [];
test.beforeAll(async ({ browser }, testInfo) => {
  const project = testInfo.project.name;
  [SUBMIT_PR, SUBMIT_APP_PR, SUBMIT_AUTHOR_PR] = [BASE_PR, BASE_APP_PR, BASE_AUTHOR_PR].map((pr) => forProject(pr, project));
  SUBMIT_THREAD = threadForProject(BASE_THREAD, project);
  ALL_PRS = [SUBMIT_PR, SUBMIT_APP_PR, SUBMIT_AUTHOR_PR];
  const context = await browser.newContext({ baseURL: E2E_APP_ORIGIN });
  try {
    await serveBuilt(context);
    await signIn(await context.newPage());
    session = await context.cookies();
  } finally {
    await context.close();
  }
});

test.beforeEach(async ({ page }) => {
  const context = page.context();
  await serveBuilt(context);
  await context.route(/github(usercontent)?\.com/, (route) => route.abort());
  await context.addCookies(session);
});

test.afterEach(async ({ page }) => {
  // Put every moved head back, and leave no pending review behind. DELETE /__head, not the global
  // DELETE /__requests reset: other specs run alongside this one and read the request log.
  for (const pr of ALL_PRS) {
    expect((await page.request.delete(`${MOCK_GITHUB_ORIGIN}/__head`, { data: pr })).ok()).toBe(true);
  }
  for (const pr of ALL_PRS) {
    const pending = await api(page, 'getPendingReview', pr, {});
    if (!pending.ok) throw new Error('Could not read the pending review for cleanup');
    if (!pending.data) continue;
    expect(await api(page, 'discardReview', pr, { reviewId: pending.data.reviewId })).toMatchObject({ ok: true });
  }
});

test('a moved head blocks Approve until the new commits are seen, then submits on the new head', async ({ page }) => {
  const sent = watch(page);
  await openFile(page, SUBMIT_PR);
  const { opener, panel, announcement } = submitUi(page);
  await expect(opener).toHaveText('Submit review');
  await opener.click();
  await expect(panel.getByRole('textbox', { name: 'Summary' })).toBeFocused();
  await panel.getByRole('radio', { name: 'Approve' }).check();

  // Someone pushes while the panel is open.
  const moved = await page.request.post(`${MOCK_GITHUB_ORIGIN}/__head`, {
    data: {
      ...SUBMIT_PR, headOid: NEW_HEAD,
      commits: [{ sha: NEW_HEAD, author: { login: 'writer-a' }, commit: { message: 'Fix the upgrade steps\n\nLonger explanation.' } }],
      files: [{ filename: 'docs/upgrade.md', status: 'added' }],
    },
  });
  expect(moved.ok()).toBe(true);

  const submit = panel.getByRole('button', { name: 'Submit review', exact: true });
  await submit.click();
  await expect(panel.getByRole('heading', { name: 'New commits since you opened this pull request' })).toBeVisible();
  await expect(panel.getByText('Fix the upgrade steps (writer-a)', { exact: true })).toBeVisible();
  await expect(panel.getByText('docs/upgrade.md', { exact: true })).toBeVisible();
  const reason = panel.getByText('Look over the new commits before you approve or request changes.', { exact: true });
  await expect(reason).toBeVisible();
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveAttribute('aria-describedby', (await reason.getAttribute('id')) ?? 'missing');
  expect(sent('submitReview'), 'nothing is sent while the new commits are unseen').toHaveLength(0);

  await panel.getByRole('checkbox', { name: "I've seen these" }).check();
  await expect(submit).toBeEnabled();
  await submit.click();

  await expect(announcement).toHaveText('Your review was submitted.');
  await expect(panel).toHaveCount(0);
  await expect(opener).toBeFocused();
  expect(sent('createPendingReview')).toHaveLength(1);
  expect(sent('createPendingReview')[0]!.vars).toEqual({ commitOid: NEW_HEAD });
  expect(sent('submitReview')).toHaveLength(1);
  expect(sent('submitReview')[0]!.vars).toMatchObject({ event: 'APPROVE', body: '', expectedHeadOid: NEW_HEAD });
});

test('Approve asks before approving a file the reviewer has not reviewed here', async ({ page }) => {
  const sent = watch(page);
  await openFile(page, SUBMIT_APP_PR);
  const { opener, panel, announcement } = submitUi(page);
  await opener.click();
  const submit = panel.getByRole('button', { name: 'Submit review', exact: true });
  await expect(submit).toBeDisabled(); // Comment with no summary and no drafts
  await panel.getByRole('radio', { name: 'Approve' }).check();

  const ack = panel.getByRole('checkbox', { name: 'Approving also approves 1 file you have not reviewed here.' });
  await expect(ack).toBeVisible();
  await expect(panel.getByText('src/app.ts', { exact: true })).toBeVisible();
  await expect(panel.getByText('Tick the box to approve the files you have not reviewed here.', { exact: true })).toBeVisible();
  await expect(submit).toBeDisabled();

  await ack.check();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(announcement).toHaveText('Your review was submitted.');
  expect(sent('submitReview')).toHaveLength(1);
  expect(sent('submitReview')[0]!.vars).toMatchObject({ event: 'APPROVE', body: '', expectedHeadOid: HEAD_OID });
});

test('Discard review asks first, keeps the drafts on Keep, and deletes them on Discard', async ({ page }) => {
  const sent = watch(page);
  const created = await api(page, 'createPendingReview', SUBMIT_PR, { commitOid: HEAD_OID });
  if (!created.ok) throw new Error('Could not create the pending review');
  for (const body of ['First draft note.', 'Second draft note.']) {
    expect(await api(page, 'addDraftThread', SUBMIT_PR, {
      reviewId: created.data.reviewId, path: SUBMIT_FILE, body, subjectType: 'FILE',
    })).toMatchObject({ ok: true });
  }
  await openFile(page, SUBMIT_PR);
  const { opener, panel, announcement } = submitUi(page);
  await expect(opener).toHaveText('Submit review (2)');
  await opener.click();

  const discard = panel.getByRole('button', { name: 'Discard review', exact: true });
  await discard.click();
  await expect(panel.getByText('Discard your pending review? Its 2 draft comments will be deleted.', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Keep', exact: true })).toBeFocused();
  await panel.getByRole('button', { name: 'Keep', exact: true }).click();
  await expect(panel.getByText(/^Discard your pending review\?/)).toHaveCount(0);
  await expect(discard).toBeFocused();
  expect(sent('discardReview'), 'Keep sends nothing').toHaveLength(0);

  await discard.click();
  await panel.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(announcement).toHaveText('Your pending review was discarded.');
  await expect(panel).toHaveCount(0);
  await expect(opener).toBeFocused();
  await expect(opener).toHaveText('Submit review');
  expect(sent('discardReview')).toHaveLength(1);
  expect(sent('discardReview')[0]!.vars).toEqual({ reviewId: created.data.reviewId });
  expect(await api(page, 'getPendingReview', SUBMIT_PR, {})).toMatchObject({ ok: true, data: null });
});

test('Resolve and Unresolve act at once, and a resolved thread hides when Show resolved is off', async ({ page }) => {
  const sent = watch(page);
  await openFile(page, SUBMIT_PR);
  const card = page.locator(`[data-review-card="${SUBMIT_THREAD}"]`);
  await page.getByLabel('Show resolved').check();

  await card.getByRole('button', { name: 'Resolve', exact: true }).click();
  const unresolve = card.getByRole('button', { name: 'Unresolve', exact: true });
  await expect(unresolve).toBeVisible();
  await expect(unresolve).toBeFocused();
  expect(sent('resolveThread')).toHaveLength(1);
  expect(sent('resolveThread')[0]!.vars).toEqual({ threadId: SUBMIT_THREAD });

  await unresolve.click();
  const resolve = card.getByRole('button', { name: 'Resolve', exact: true });
  await expect(resolve).toBeVisible();
  expect(sent('unresolveThread')).toHaveLength(1);
  expect(sent('unresolveThread')[0]!.vars).toEqual({ threadId: SUBMIT_THREAD });

  // With Show resolved off, the resolved card leaves the margin. Turn it back on to restore the thread.
  await page.getByLabel('Show resolved').uncheck();
  await resolve.click();
  await expect(card).toHaveCount(0);
  await page.getByLabel('Show resolved').check();
  await card.getByRole('button', { name: 'Unresolve', exact: true }).click();
  await expect(card.getByRole('button', { name: 'Resolve', exact: true })).toBeVisible();
  expect(sent('resolveThread')).toHaveLength(2);
  expect(sent('unresolveThread')).toHaveLength(2);
});

test('the author of the pull request sees only Comment', async ({ page }) => {
  const sent = watch(page);
  await openFile(page, SUBMIT_AUTHOR_PR);
  const { opener, panel, announcement } = submitUi(page);
  await opener.click();
  await expect(panel.getByRole('textbox', { name: 'Summary' })).toBeFocused();
  await expect(panel.getByRole('radio')).toHaveCount(0);
  await expect(panel.getByRole('radiogroup')).toHaveCount(0);

  const submit = panel.getByRole('button', { name: 'Submit review', exact: true });
  await expect(submit).toBeDisabled();
  await expect(panel.getByText('Add a summary or at least one comment.', { exact: true })).toBeVisible();
  await panel.getByRole('textbox', { name: 'Summary' }).fill('Ready for another look.');
  await expect(submit).toBeEnabled();
  await submit.click();

  await expect(announcement).toHaveText('Your review was submitted.');
  expect(sent('submitReview')).toHaveLength(1);
  expect(sent('submitReview')[0]!.vars).toMatchObject({ event: 'COMMENT', body: 'Ready for another look.', expectedHeadOid: HEAD_OID });
});
