/// <reference lib="dom" />
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { FIXTURE_COUNTS } from '../mock-github/fixtures.ts';
import { createMockGitHub } from '../mock-github/handlers.ts';
import { MOCK_APP, MOCK_GITHUB_ORIGIN } from '../mock-github/app.ts';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './origins';
import { routeMockGitHub } from './mock-routes';

const KEY = 'github_pat_11E2ETESTKEY0_abcdefghijklmnop';
const PASS = 'a long passphrase for the tests';

async function pastePr(app: Page, text: string): Promise<void> {
  await app.getByLabel('Paste a pull request link').fill(text);
  await app.getByRole('button', { name: 'Open' }).click();
}

/** Mode 1: the app, signed out, then one key saved in the Keys window. GitHub is the in-process mock. */
async function signInWithOwnKey(context: BrowserContext): Promise<{ app: Page; mock: ReturnType<typeof createMockGitHub> }> {
  const mock = createMockGitHub();
  await routeMockGitHub(context, mock);
  const app = await context.newPage();
  await app.route('**/api/config', (route) => route.fulfill({ json: { githubApp: false, appSlug: null, vaultOrigin: E2E_VAULT_ORIGIN } }));
  await app.route('**/api/session', (route) => route.fulfill({ status: 401, json: { code: 'signed_out', message: 'x', requestId: 'r' } }));
  await app.goto('/');
  const popupPromise = context.waitForEvent('page');
  await app.getByRole('button', { name: 'Your own key' }).click();
  const keys = await popupPromise;
  await keys.locator('input[name="storage"][value="passphrase"]').check();
  await keys.locator('input[name="passphrase"]').fill(PASS);
  await keys.locator('input[name="passphrase2"]').fill(PASS);
  await keys.locator('form[data-form="setup"] button[type="submit"]').click();
  await expect(keys.locator('[data-form="add-key"]')).toBeVisible();
  await keys.locator('input[name="owner"]').fill('acme');
  await keys.locator('input[name="key"]').fill(KEY);
  await keys.locator('[data-form="add-key"] [data-act="add-key"]').click();
  await expect(keys.locator('[data-role="message"]')).toContainText('Saved your key for acme');
  await keys.close();
  await expect(app.locator('[data-role="who"]')).toContainText('Signed in with your own key');
  return { app, mock };
}

test.describe('your own key', () => {
  test('paste a link → file list with comment counts → open spec.md', async ({ context }) => {
    const { app, mock } = await signInWithOwnKey(context);
    await pastePr(app, 'https://github.com/acme/docs/pull/1/files');
    await expect(app).toHaveURL(/#\/acme\/docs\/pull\/1$/);
    await expect(app.getByRole('heading', { level: 1 })).toContainText('Rewrite the contributor guide');

    const row = (path: string) => app.locator('li', { hasText: path });
    await expect(row('docs/guide.md')).toContainText(`${FIXTURE_COUNTS['docs/guide.md']} comments`);
    await expect(row('docs/spec.md')).toContainText(`${FIXTURE_COUNTS['docs/spec.md']} comments`);
    await expect(row('docs/old.md')).toContainText('removed');
    await expect(row('docs/old.md').locator('a')).toHaveCount(0);
    await expect(row('src/app.ts')).toContainText('not shown in Review-MD');
    await expect(row('src/app.ts').locator('a')).toHaveCount(0);
    // a plain open PR has no state banner
    await expect(app.locator('[data-role="state-banner"]')).toHaveCount(0);

    await row('docs/spec.md').getByRole('link').click();
    await expect(app).toHaveURL(/#\/acme\/docs\/pull\/1\?file=docs%2Fspec\.md$/);
    await expect(app.locator('[data-role="open-file"]')).toContainText('docs/spec.md');

    // the client only ever named catalog operations; the mock saw them by name
    const ops = mock.requests.map((r) => r.op).filter(Boolean);
    expect(ops).toEqual(expect.arrayContaining(['getPullRequest', 'getWriteAccess', 'listThreads']));
    expect(mock.requests.filter((r) => r.path.startsWith('/repos/') && r.path.endsWith('/files'))).not.toHaveLength(0);
    expect(mock.requests.filter((r) => r.status === 404)).toEqual([]);

    // the PR is remembered in the recent list
    await app.getByRole('link', { name: 'Review-MD', exact: true }).click();
    await expect(app.locator('.recent')).toContainText('acme/docs#1');
  });

  test('no key for the owner: the page offers to add one, and the Keys window opens for that owner from the click', async ({ context }) => {
    const { app } = await signInWithOwnKey(context);
    await app.goto('/#/zed/docs/pull/3');
    const add = app.getByRole('button', { name: 'Add your own key for zed' });
    await expect(add).toBeVisible();
    const popupPromise = context.waitForEvent('page');
    await add.click();
    const keys = await popupPromise;
    expect(new URL(keys.url()).origin).toBe(E2E_VAULT_ORIGIN);
    await expect(keys).toHaveURL(/#from=app&owner=zed&pr=zed\/docs\/3$/);
  });

  test('a PR with no Markdown shows the empty state and what it does contain', async ({ context }) => {
    const { app } = await signInWithOwnKey(context);
    await app.goto('/#/acme/docs/pull/2');
    await expect(app.getByText('This PR has no Markdown files to review')).toBeVisible();
    await expect(app.getByText('src/app.ts')).toBeVisible();
    await expect(app.getByText('docs/old.md')).toBeVisible();
  });

  test('a merged PR opens with a banner that explains edits are off', async ({ context }) => {
    const { app } = await signInWithOwnKey(context);
    await app.goto('/#/acme/docs/pull/3');
    await expect(app.locator('[data-role="state-banner"]')).toContainText('This pull request is merged');
    await expect(app.getByRole('link', { name: 'docs/guide.md' })).toBeVisible();
  });
});

// Mode 2 goes through the real Worker, which is pointed at the mock server (see wrangler.jsonc env `e2e`).
test.describe('Sign in with GitHub', () => {
  async function signIn(page: Page): Promise<void> {
    // No request escapes to the real GitHub, in any of these tests.
    await page.context().route(/github(usercontent)?\.com/, (route) => route.abort());
    await page.goto('/');
    await page.getByRole('link', { name: 'Sign in with GitHub' }).click();
    // The mock's authorize page redirects straight back; the Worker finishes the sign-in and returns to the app.
    await expect(page).toHaveURL(E2E_APP_ORIGIN + '/');
    await expect(page.locator('[data-role="who"]')).toContainText('Signed in as octo-e2e');
  }

  test('sign in → paste a PR link → file list → sign out', async ({ page }) => {
    await signIn(page);
    await pastePr(page, 'acme/docs#1');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Rewrite the contributor guide');
    await expect(page.locator('li', { hasText: 'docs/spec.md' })).toContainText(`${FIXTURE_COUNTS['docs/spec.md']} comments`);
    await expect(page.locator('[data-role="state-banner"]')).toHaveCount(0);

    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
    // the cookies are gone: the Worker no longer knows this browser
    expect(await page.evaluate(async () => (await fetch('/api/session', { headers: { 'X-ReviewMD': '1' } })).status)).toBe(401);
  });

  test('the app is not installed on a public repo: it opens read-only with Install and Request', async ({ page }) => {
    await signIn(page);
    await page.goto('/#/outsider/public-docs/pull/1');
    await expect(page.getByText("Review-MD isn't installed on outsider yet")).toBeVisible();
    const href = `https://github.com/apps/${MOCK_APP.slug}/installations/new`;
    for (const name of [/^Install/, /^Request/]) {
      const a = page.getByRole('link', { name });
      await expect(a).toHaveAttribute('href', href);
      await expect(a).toHaveAttribute('rel', 'noopener noreferrer');
    }
    await expect(page.getByRole('link', { name: 'docs/guide.md' })).toBeVisible();
  });

  test('the app is not installed on a private repo: the PR does not open and the page says to install first', async ({ page }) => {
    await signIn(page);
    await page.goto('/#/secret/private-docs/pull/1');
    await expect(page.getByText('Review-MD must be installed on secret before this pull request can open')).toBeVisible();
    await expect(page.getByRole('link', { name: /^Install/ })).toBeVisible();
    await expect(page.locator('li', { hasText: '.md' })).toHaveCount(0);
  });

  test('the mock is what the Worker talked to', async ({ page, request }) => {
    await signIn(page);
    const seen = (await (await request.get(`${MOCK_GITHUB_ORIGIN}/__requests`)).json()) as Array<{ path: string }>;
    expect(seen.some((r) => r.path === '/login/oauth/access_token')).toBe(true);
  });
});
