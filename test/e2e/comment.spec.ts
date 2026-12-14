/// <reference lib="dom" />
import { expect, test, type Cookie, type Locator, type Page } from '@playwright/test';
import { gwError } from '../../shared/gateway/errors.ts';
import type { OpRequest, OpResult } from '../../shared/gateway/types.ts';
import { MOCK_VIEWER } from '../mock-github/app.ts';
import { COMMENT_FILE, COMMENT_PR as BASE_PR, COMMENT_THREAD as BASE_THREAD, forProject, threadForProject } from '../mock-github/fixtures.ts';
import { serveBuilt, signIn } from './built-app';
import { E2E_APP_ORIGIN } from './origins';

const GATEWAY_URL = `${E2E_APP_ORIGIN}/api/gh/op`;
// F-57: this browser project's own copy of the pull request, so another project running at the same time never discards
// or changes this one's drafts. Set in beforeAll (a worker runs one project).
let COMMENT_PR = BASE_PR;
let COMMENT_THREAD = BASE_THREAD;
let OPEN_FILE = '';
let SUBMITTED_CARD = '';
let DRAFT_CARD = '';
const PATCHED_PHRASE = 'second step';
const OUTSIDE_PHRASE = 'published overview';

function watch(page: Page) {
  const drafts: OpRequest<'addDraftThread'>[] = [];
  page.on('request', (request) => {
    if (request.url() !== GATEWAY_URL || request.method() !== 'POST') return;
    const call = request.postDataJSON() as OpRequest;
    if (call.op === 'addDraftThread') drafts.push(call as OpRequest<'addDraftThread'>);
  });
  return drafts;
}

async function openComment(page: Page, phrase: string) {
  await expect(page.locator('[data-role="doc-body"]').getByText(phrase)).toBeVisible();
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

async function deleteDraft(container: Locator) {
  await container.getByRole('button', { name: 'Delete', exact: true }).click();
  const prompt = container.getByText('Delete this draft?', { exact: true });
  await prompt.locator('..').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(container).toHaveCount(0);
}

test.describe.configure({ mode: 'serial' });

// Sign in once for the whole file. The app limits sign-in requests a minute per address (AUTH_LIMITER; the e2e
// environment allows more, F-57), and the suite's other specs sign in too: one sign-in per test here once pushed a
// parallel spec's sign-in over the limit ("?signin=busy"). Each test gets a fresh context carrying the same session cookies.
let session: Cookie[] = [];
test.beforeAll(async ({ browser }, testInfo) => {
  COMMENT_PR = forProject(BASE_PR, testInfo.project.name);
  COMMENT_THREAD = threadForProject(BASE_THREAD, testInfo.project.name);
  OPEN_FILE = `/#/${COMMENT_PR.owner}/${COMMENT_PR.repo}/pull/${COMMENT_PR.number}?file=${encodeURIComponent(COMMENT_FILE)}`;
  SUBMITTED_CARD = `[data-review-card="${COMMENT_THREAD}"]`;
  DRAFT_CARD = `[data-review-card]:not(${SUBMITTED_CARD})`;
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
  await page.goto(OPEN_FILE);
  await expect(page.locator('[data-role="who"]')).toContainText('Signed in as octo-e2e');
});

test.afterEach(async ({ page }) => {
  // Removing the last draft leaves an empty pending review in the mock.
  // The Worker serves an op only for the account the caller names (X-RMD-Uid, F-6): the mock's signed-in user.
  const headers = { Origin: E2E_APP_ORIGIN, 'X-ReviewMD': '1', 'X-RMD-Uid': String(MOCK_VIEWER.id) };
  const response = await page.request.post(GATEWAY_URL, {
    headers, data: { op: 'getPendingReview', pr: COMMENT_PR, vars: {} },
  });
  const pending = await response.json() as OpResult<'getPendingReview'>;
  if (!pending.ok) throw new Error('Could not read the pending review for cleanup');
  if (!pending.data) return;
  const discard = await page.request.post(GATEWAY_URL, {
    headers, data: { op: 'discardReview', pr: COMMENT_PR, vars: { reviewId: pending.data.reviewId } },
  });
  expect(await discard.json()).toMatchObject({ ok: true });
});

test('a Rendered selection in the patch creates an editable line draft with an outlined earmark', async ({ page }) => {
  const drafts = watch(page);
  const panel = await openComment(page, PATCHED_PHRASE);
  const field = panel.getByRole('combobox');
  await field.fill('Please check this @review');
  await expect(panel.getByRole('listbox').getByRole('option', { name: '@reviewer-a', exact: true })).toBeVisible();
  await field.press('Enter');
  await expect(field).toHaveValue('Please check this @reviewer-a ');
  await panel.getByRole('button', { name: 'Add to review', exact: true }).click();

  const draft = page.locator(DRAFT_CARD);
  await expect(draft.getByText('Draft', { exact: true })).toBeVisible();
  await expect(draft.locator('.rmd-comment-body')).toContainText('Please check this @reviewer-a');
  expect(drafts[0]?.pr).toEqual(COMMENT_PR);
  expect(drafts[0]?.vars.subjectType).toBe('LINE');
  expect(drafts[0]?.vars.line).toBe(7);

  await page.getByRole('button', { name: 'Source', exact: true }).click();
  const gutter = page.locator('[data-role="source-view"]').locator('.cm-earmark-gutter');
  await expect(gutter.getByLabel('1 draft comment', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Rendered', exact: true }).click();

  await draft.getByRole('button', { name: 'Edit', exact: true }).click();
  await draft.getByRole('combobox', { name: 'Edit draft' }).fill('Please clarify the second step.');
  await draft.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(draft.locator('.rmd-comment-body')).toContainText('Please clarify the second step.');
  await deleteDraft(draft);
});

test('a Rendered selection outside the patch creates a file draft with the visible quote', async ({ page }) => {
  const drafts = watch(page);
  const panel = await openComment(page, OUTSIDE_PHRASE);
  await panel.getByRole('combobox').fill('Could we update this overview?');
  await panel.getByRole('button', { name: 'Add to review', exact: true }).click();

  const draft = page.locator(DRAFT_CARD);
  await expect(draft.getByText('Draft', { exact: true })).toBeVisible();
  expect(drafts[0]?.pr).toEqual(COMMENT_PR);
  expect(drafts[0]?.vars.subjectType).toBe('FILE');
  expect(drafts[0]?.vars.body.startsWith(`> \`\`\`\n> ${OUTSIDE_PHRASE}\n> \`\`\`\n\n`), 'file comment starts with the selected quote, as written').toBe(true);
  await deleteDraft(draft);
});

test('a reply shows when it will post and appears on the submitted thread', async ({ page }) => {
  const card = page.locator(SUBMITTED_CARD);
  const reply = card.getByRole('button', { name: 'Reply', exact: true });
  await reply.click();
  const composer = card.locator('.rmd-composer');
  await expect(composer.getByText('Replies post right away', { exact: true })).toBeVisible();
  await composer.getByRole('button', { name: 'Cancel', exact: true }).click();

  const panel = await openComment(page, PATCHED_PHRASE);
  await panel.getByRole('combobox').fill('A draft to start the review.');
  await panel.getByRole('button', { name: 'Add to review', exact: true }).click();
  const draft = page.locator(DRAFT_CARD);
  await expect(draft.getByText('Draft', { exact: true })).toBeVisible();

  await reply.click();
  await expect(composer.getByText('Your reply will be sent with your review', { exact: true })).toBeVisible();
  await composer.getByRole('combobox', { name: 'Reply' }).fill('I will add an example to the checklist.');
  await composer.getByRole('button', { name: 'Reply', exact: true }).click();
  const posted = card.locator('.rmd-thread-reply');
  await expect(posted).toContainText('I will add an example to the checklist.');
  await deleteDraft(posted);
  await deleteDraft(draft);
});

// A panel opened low in a short window, with more in it than fits below its top (here the reviewer made the text box
// taller, as dragging its corner does; notes and messages do the same), ends 0.5rem inside the window and scrolls, so
// its buttons take a mouse click. Nothing is written to GitHub: the Worker's answer to the write is stood in for.
test('a comment panel taller than the room below it ends inside a short window, and its buttons take a mouse click', async ({ page }) => {
  const height = 520;
  await page.setViewportSize({ width: 1000, height });
  const writes: string[] = [];
  await page.route(GATEWAY_URL, async (route) => {
    const call = route.request().postDataJSON() as OpRequest;
    if (call.op !== 'createPendingReview' && call.op !== 'addDraftThread') { await route.fallback(); return; }
    writes.push(call.op);
    await route.fulfill({ status: 429, json: { ok: false, error: gwError('write_cap', { retryAfterSec: 60 }), requestId: 'e2e' } });
  });
  const panel = await openComment(page, 'remaining details');
  const field = panel.getByRole('combobox');
  await field.fill('This should say which details.');
  await field.evaluate((el) => { el.style.height = '30rem'; });  const inside = async () => {
    const box = await panel.boundingBox();
    if (!box) throw new Error('The comment panel is not drawn');
    expect(box.y + box.height, 'the panel ends 0.5rem inside the window').toBeLessThanOrEqual(height - 8);
  };
  expect(await panel.evaluate((el) => el.getBoundingClientRect().top), 'opened low: its top is held at 18rem from the bottom').toBe(height - 18 * 16);
  expect(await panel.evaluate((el) => el.scrollHeight), 'its content is taller than 18rem').toBeGreaterThan(18 * 16);
  await inside();

  await panel.getByRole('button', { name: 'Add to review', exact: true }).click();
  await expect(panel.getByText(gwError('write_cap').message, { exact: true })).toBeVisible();
  expect(writes).toEqual(['createPendingReview']);
  await inside();
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(panel).toHaveCount(0);
});

test('the Source gutter opens the composer for its line and Cancel restores focus', async ({ page }) => {
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  const source = page.locator('[data-role="source-view"]');
  const line = source.locator('.cm-line').filter({ hasText: PATCHED_PHRASE });
  const gutter = source.locator('.cm-earmark-gutter');
  await line.scrollIntoViewIfNeeded();
  const lineBox = await line.boundingBox();
  const gutterBox = await gutter.boundingBox();
  if (!lineBox || !gutterBox) throw new Error('Could not locate the Source line and its gutter');
  await page.mouse.click(gutterBox.x + gutterBox.width / 2, lineBox.y + lineBox.height / 2);

  const panel = page.locator('.rmd-comment-panel');
  await expect(panel.getByRole('combobox', { name: 'Comment' })).toBeFocused();
  const anchorBottom = await panel.evaluate((el) =>
    parseFloat(el.style.getPropertyValue('--rmd-comment-top')) - 4);
  expect(anchorBottom).toBeGreaterThan(lineBox.y);
  expect(anchorBottom).toBeLessThanOrEqual(lineBox.y + lineBox.height + 1);
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(source.locator('.cm-scroller')).toBeFocused();
});

test('keyboard only: a Source caret offers its line, Tab reaches the button, and c opens a selection', async ({ page }) => {
  const drafts = watch(page);
  await page.getByRole('button', { name: 'Source', exact: true }).focus();
  await page.keyboard.press('Enter');
  const content = page.locator('[data-role="source-view"] .cm-content');
  await expect(content).toBeVisible();
  await content.focus();
  await expect(content).toBeFocused();
  // Line 7 is the line this PR changed ("The checklist now has a second step.").
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowDown');
  // Wait for the button, as a person would see it before tabbing (a Tab before it is drawn failed once under load).
  const choice = page.locator('.rmd-comment-choice');
  await expect(choice).toHaveText('Comment on line 7');
  await page.keyboard.press('Tab');
  await expect(choice).toBeFocused();
  await page.keyboard.press('Enter');
  const panel = page.locator('.rmd-comment-panel');
  const field = panel.getByRole('combobox', { name: 'Comment' });
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);

  await content.focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  await page.keyboard.press('c');
  await expect(field).toBeFocused();
  await page.keyboard.type('Typed without a mouse');
  await page.keyboard.press('Control+Enter');
  await expect(panel).toHaveCount(0);
  await expect.poll(() => drafts.length).toBe(1);
  expect(drafts[0]!.vars).toMatchObject({ path: COMMENT_FILE, subjectType: 'LINE', line: 7 });
  expect(drafts[0]!.vars).not.toHaveProperty('startLine');
  expect(drafts[0]!.vars.body).toContain('Typed without a mouse');
  await expect(page.locator(DRAFT_CARD)).toHaveCount(1);
});
