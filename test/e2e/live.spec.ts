/// <reference lib="dom" />
import { expect, test, type Cookie, type Page } from '@playwright/test';
import type { OpName, OpRequest, OpResult, PrRef } from '../../shared/gateway/types.ts';
import { MOCK_GITHUB_ORIGIN, MOCK_VIEWER } from '../mock-github/app.ts';
import { forProject, HEAD_OID, LIVE_FILE, LIVE_PR as BASE_PR, LIVE_THREAD as BASE_THREAD, threadForProject } from '../mock-github/fixtures.ts';
import { serveBuilt, signIn } from './built-app';
import { E2E_APP_ORIGIN } from './origins';

const GATEWAY_URL = `${E2E_APP_ORIGIN}/api/gh/op`;
// The Worker serves an op only for the account the caller names (X-RMD-Uid, F-6): the mock's signed-in user.
const GATEWAY_HEADERS = { Origin: E2E_APP_ORIGIN, 'X-ReviewMD': '1', 'X-RMD-Uid': String(MOCK_VIEWER.id) };
const NEW_HEAD = 'f'.repeat(40);
// F-57: this browser project's own copy of the pull request (set in beforeAll; a worker runs one project).
let LIVE_PR: PrRef = BASE_PR;
let LIVE_THREAD = BASE_THREAD;
const DOC_TEXT = 'The status page shows the latest build.';
const INTERVAL_MS = 30_000;
const IDLE_MS = 600_000;
const BANNER = 'This pull request has new commits since you opened it.';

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

/** The clock is installed before the page loads, so the app's own timers (the poller, its idle check) follow it. */
async function openFile(page: Page) {
  await page.clock.install({ time: new Date() });
  await page.goto(`/#/${LIVE_PR.owner}/${LIVE_PR.repo}/pull/${LIVE_PR.number}?file=${encodeURIComponent(LIVE_FILE)}`);
  await expect(page.locator('[data-role="who"]')).toContainText('Signed in as octo-e2e');
  await expect(page.locator('[data-role="doc-body"]').getByText(DOC_TEXT)).toBeVisible();
}

/**
 * Jump the page's clock forward one interval until `done` passes. Playwright's own expect polling runs on real time, and a tick
 * only reschedules once the previous poll's response has been handled, so one jump can land before the next timer exists.
 */
async function tickUntil(page: Page, done: () => Promise<void>) {
  await expect(async () => {
    await page.clock.fastForward(INTERVAL_MS);
    await done();
  }).toPass({ timeout: 20_000, intervals: [250, 500, 1000] });
}

test.describe.configure({ mode: 'serial' });

// Sign in once for the whole file (see comment.spec.ts: the app limits sign-ins a minute per address).
let session: Cookie[] = [];
test.beforeAll(async ({ browser }, testInfo) => {
  LIVE_PR = forProject(BASE_PR, testInfo.project.name);
  LIVE_THREAD = threadForProject(BASE_THREAD, testInfo.project.name);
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
  // Put the head back and leave no pending review behind. DELETE /__head, not the global DELETE /__requests reset:
  // other specs run alongside this one and read the request log.
  expect((await page.request.delete(`${MOCK_GITHUB_ORIGIN}/__head`, { data: LIVE_PR })).ok()).toBe(true);
  const pending = await api(page, 'getPendingReview', LIVE_PR, {});
  if (!pending.ok) throw new Error('Could not read the pending review for cleanup');
  if (!pending.data) return;
  expect(await api(page, 'discardReview', LIVE_PR, { reviewId: pending.data.reviewId })).toMatchObject({ ok: true });
});

test('a reply made elsewhere appears in the margin without a reload', async ({ page }) => {
  const sent = watch(page);
  await openFile(page);
  const card = page.locator(`[data-review-card="${LIVE_THREAD}"]`);
  await expect(card).toContainText('Should this name the build number?');
  expect(sent('pollPr'), 'the first poll is one interval after the page loads').toHaveLength(0);

  // The mock keeps every reply for its lifetime, so each run (a retry, --repeat-each) needs its own text.
  const reply = `The build number is in the footer (run ${test.info().repeatEachIndex}.${test.info().retry}).`;
  expect(await api(page, 'replyToThread', LIVE_PR, { threadId: LIVE_THREAD, body: reply, expectedPending: false })).toMatchObject({ ok: true });
  await expect(card).not.toContainText(reply);

  await tickUntil(page, async () => { await expect(card).toContainText(reply, { timeout: 1000 }); });
  expect(sent('pollPr').length).toBeGreaterThan(0);
  expect(sent('pollPr')[0]!.pr).toEqual(LIVE_PR);
  expect(sent('getPullRequest'), 'the page was not reloaded').toHaveLength(1);
});

test('a moved head shows the new-commits banner, and its button loads the latest version', async ({ page }) => {
  const sent = watch(page);
  await openFile(page);
  const banner = page.getByRole('status').filter({ hasText: BANNER });
  await expect(banner).toHaveCount(0);

  const moved = await page.request.post(`${MOCK_GITHUB_ORIGIN}/__head`, {
    data: {
      ...LIVE_PR, headOid: NEW_HEAD,
      commits: [{ sha: NEW_HEAD, author: { login: 'writer-a' }, commit: { message: 'Update the status page' } }],
      files: [{ filename: LIVE_FILE, status: 'modified' }],
    },
  });
  expect(moved.ok()).toBe(true);

  await tickUntil(page, async () => { await expect(banner).toBeVisible({ timeout: 1000 }); });
  await expect(banner).toHaveText(BANNER);
  await expect(banner).toHaveCount(1);
  expect(sent('getPullRequest')).toHaveLength(1);

  const readsBeforeReload = sent('getFileText').length;
  await page.getByRole('button', { name: 'Show the latest version', exact: true }).click();
  await expect(banner).toHaveCount(0);
  await expect(page.locator('[data-role="doc-body"]').getByText(DOC_TEXT)).toBeVisible();
  expect(sent('getPullRequest'), 'the button loads the pull request again').toHaveLength(2);
  expect(sent('getFileText').slice(readsBeforeReload)).toContainEqual({
    op: 'getFileText', pr: LIVE_PR, vars: { ref: NEW_HEAD, path: LIVE_FILE },
  });
});

test('polling stops after 10 idle minutes and resumes on a key press', async ({ page }) => {
  const sent = watch(page);
  await openFile(page);

  // No activity for 10 minutes. The jump can fire one last poll on its way, so let that settle before counting.
  await page.clock.fastForward(IDLE_MS + INTERVAL_MS);
  await page.waitForTimeout(500);
  const settled = sent('pollPr').length;

  for (let i = 0; i < 3; i += 1) {
    await page.clock.fastForward(INTERVAL_MS * 2);
    await page.waitForTimeout(250);
  }
  expect(sent('pollPr'), 'no poll while the page is idle').toHaveLength(settled);

  await page.keyboard.press('Shift');
  await tickUntil(page, async () => { expect(sent('pollPr').length).toBeGreaterThan(settled); });
});

/** Opens the file without the fake clock: these tests use no timers. */
async function openPage(page: Page) {
  await page.goto(`/#/${LIVE_PR.owner}/${LIVE_PR.repo}/pull/${LIVE_PR.number}?file=${encodeURIComponent(LIVE_FILE)}`);
  await expect(page.locator('[data-role="who"]')).toContainText('Signed in as octo-e2e');
  await expect(page.locator('[data-role="doc-body"]').getByText(DOC_TEXT)).toBeVisible();
}

/** Selects `phrase` in the Rendered view and opens the comment composer on it. */
async function openComment(page: Page, phrase: string) {
  await page.evaluate((text) => {
    const body = document.querySelector('[data-role="doc-body"]')!;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const start = node.textContent?.indexOf(text) ?? -1;
      if (start < 0) continue;
      document.getSelection()!.setBaseAndExtent(node, start, node, start + text.length);
      return;
    }
    throw new Error(`Could not select "${text}" in the document`);
  }, phrase);
  await page.locator('.rmd-comment-choice').and(page.getByRole('button', { name: 'Comment', exact: true })).click();
  const panel = page.locator('.rmd-comment-panel');
  await expect(panel.getByRole('combobox', { name: 'Comment' })).toBeFocused();
  return panel;
}

const moveHead = (page: Page) => page.request.post(`${MOCK_GITHUB_ORIGIN}/__head`, {
  data: {
    ...LIVE_PR, headOid: NEW_HEAD,
    commits: [{ sha: NEW_HEAD, author: { login: 'writer-a' }, commit: { message: 'Update the status page' } }],
    files: [{ filename: LIVE_FILE, status: 'modified' }],
  },
});

test('F-15: a comment added after new commits starts the review on them and is added as a file comment', async ({ page }) => {
  const sent = watch(page);
  await openPage(page);
  const panel = await openComment(page, 'latest build');
  await panel.getByRole('combobox').fill('Written before the push.');
  expect((await moveHead(page)).ok()).toBe(true);

  await panel.getByRole('button', { name: 'Add to review', exact: true }).click();
  await expect(panel.getByText('Press Add to review again to add it as a file comment.', { exact: true })).toBeVisible();
  await expect(panel.getByText('This pull request has new commits since you opened it, so this comment is added as a file comment.', { exact: true })).toBeVisible();
  await expect(panel.getByRole('combobox')).toHaveValue('Written before the push.');
  expect(sent('addDraftThread'), 'nothing is added before the reviewer confirms').toHaveLength(0);
  expect(sent('createPendingReview').map((c) => c.vars)).toEqual([{ commitOid: HEAD_OID }, { commitOid: NEW_HEAD }]);

  // The panel now holds two notes; it stays inside the window (and scrolls), so the button takes a mouse click.
  await panel.getByRole('button', { name: 'Add to review', exact: true }).click();
  await expect(panel).toHaveCount(0);
  expect(sent('addDraftThread')).toHaveLength(1);
  expect(sent('addDraftThread')[0]!.vars).toMatchObject({ subjectType: 'FILE', path: LIVE_FILE });
  expect((sent('addDraftThread')[0] as OpRequest<'addDraftThread'>).vars.body).toContain('Written before the push.');
  const pending = await api(page, 'getPendingReview', LIVE_PR, {});
  expect(pending).toMatchObject({ ok: true, data: { commitOid: NEW_HEAD } });
});

test('F-15: a comment being written and the review summary survive a reload onto new commits', async ({ page }) => {
  const sent = watch(page);
  await openPage(page);
  const panel = await openComment(page, 'latest build');
  await panel.getByRole('combobox').fill('Kept across the reload.');
  const opener = page.locator('.rmd-submit > button').first();
  const submitPanel = page.getByRole('dialog', { name: 'Submit review' });
  await opener.click();
  await submitPanel.getByRole('textbox', { name: 'Summary' }).fill('Nearly there.');
  expect((await moveHead(page)).ok()).toBe(true);

  await page.reload();
  await expect(page.locator('[data-role="doc-body"]').getByText(DOC_TEXT)).toBeVisible();
  const restored = page.locator('.rmd-comment-panel').getByRole('combobox', { name: 'Comment' });
  await expect(restored).toHaveValue('Kept across the reload.');
  await expect(restored).not.toBeFocused();
  await opener.click();
  await expect(submitPanel.getByRole('textbox', { name: 'Summary' })).toHaveValue('Nearly there.');
  await submitPanel.press('Escape');

  await page.locator('.rmd-comment-panel').getByRole('button', { name: 'Add to review', exact: true }).click();
  await expect(page.locator('.rmd-comment-panel')).toHaveCount(0);
  expect(sent('addDraftThread')).toHaveLength(1);
  expect((sent('addDraftThread')[0] as OpRequest<'addDraftThread'>).vars.body).toContain('Kept across the reload.');
  expect(sent('createPendingReview').map((c) => c.vars)).toEqual([{ commitOid: NEW_HEAD }]);

  // Sent: a second reload offers nothing again.
  await page.reload();
  await expect(page.locator('[data-role="doc-body"]').getByText(DOC_TEXT)).toBeVisible();
  await expect(page.locator('[data-role="open-file"] [data-review-card]').first()).toBeVisible();
  await expect(page.locator('.rmd-comment-panel')).toHaveCount(0);
});
