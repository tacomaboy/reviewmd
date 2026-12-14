/// <reference lib="dom" />
import { expect, test, type Page } from '@playwright/test';
import { COMMENT_FILE, COMMENT_PR } from '../mock-github/fixtures.ts';
import { signInWithOwnKey } from './own-key';

// F-13 (R263): the mock now refuses what GitHub refuses. A line comment off GitHub's diff comes back as GitHub's own
// UNPROCESSABLE words ("pull_request_review_thread.line must be part of the diff"), which are not plain language. The page
// keeps the comment, says so plainly, and offers the file comment instead.

const OUTSIDE_PHRASE = 'published overview'; // line 3 of docs/spec.md; GitHub's diff covers lines 4 to 9
const FILES_URL = new RegExp(`^https://api\\.github\\.com/repos/${COMMENT_PR.owner}/${COMMENT_PR.repo}/pulls/${COMMENT_PR.number}/files(\\?|$)`);
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-expose-headers': '*' };

async function selectAndComment(page: Page, phrase: string) {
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

test('a line comment GitHub refuses keeps the text, says so plainly, and posts as a file comment', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', 'the refusal path does not depend on the browser; one run is enough');
  const { app, mock } = await signInWithOwnKey(context);
  // The page is shown a diff that starts two lines earlier than GitHub's, so it offers a line comment on line 3, which
  // GitHub (the mock) refuses. Routes added later win, so this takes the file list; every other call reaches the mock.
  await context.route(FILES_URL, async (route) => {
    const req = route.request();
    if (req.method() !== 'GET') return route.fallback();
    const res = await mock.handle(new Request(req.url(), { headers: await req.allHeaders() }));
    const files = await res.json() as { filename: string; patch?: string }[];
    const file = files.find((f) => f.filename === COMMENT_FILE)!;
    expect(file.patch!.startsWith('@@ -4,6 +4,6 @@')).toBe(true);
    file.patch = file.patch!.replace('@@ -4,6 +4,6 @@', '@@ -2,6 +2,6 @@');
    return route.fulfill({ status: res.status, headers: { ...Object.fromEntries(res.headers), ...CORS }, body: JSON.stringify(files) });
  });
  // What the page asked GitHub to add (read here only; the test never prints it).
  const asked: { subjectType: string; line: number | null; body: string }[] = [];
  context.on('request', (request) => {
    if (request.url() !== 'https://api.github.com/graphql' || request.method() !== 'POST') return;
    const sent = request.postDataJSON() as { query: string; variables: { subjectType: string; line?: number; body: string } };
    if (sent.query.startsWith('mutation RmdAddDraftThread')) asked.push({ subjectType: sent.variables.subjectType, line: sent.variables.line ?? null, body: sent.variables.body });
  });

  await app.goto(`/#/${COMMENT_PR.owner}/${COMMENT_PR.repo}/pull/${COMMENT_PR.number}?file=${encodeURIComponent(COMMENT_FILE)}`);
  const panel = await selectAndComment(app, OUTSIDE_PHRASE);
  await panel.getByRole('combobox').fill('Could we update this overview?');
  await panel.getByRole('button', { name: 'Add to review', exact: true }).click();

  await expect(panel.getByText("GitHub didn't accept this spot; posted as a file comment instead?", { exact: true })).toBeVisible();
  await expect(panel.getByRole('combobox')).toHaveValue('Could we update this overview?');
  await expect(app.locator('body')).not.toContainText('pull_request_review_thread');
  expect(asked).toEqual([{ subjectType: 'LINE', line: 3, body: expect.any(String) }]);

  await panel.getByRole('button', { name: 'Post as a file comment', exact: true }).click();
  const draft = app.locator('[data-review-card]').filter({ hasText: 'Could we update this overview?' });
  await expect(draft.getByText('Draft', { exact: true })).toBeVisible();
  await expect(app.locator('.rmd-comment-panel')).toHaveCount(0);
  expect(asked.map((a) => [a.subjectType, a.line])).toEqual([['LINE', 3], ['FILE', null]]);
  expect(asked[1]!.body.startsWith(`> \`\`\`\n> ${OUTSIDE_PHRASE}\n> \`\`\`\n\n`), 'the file comment starts with the selected quote').toBe(true);
  expect(mock.requests.filter((r) => r.op === 'addDraftThread')).toHaveLength(2);
});
