/// <reference lib="dom" />
import { expect, test, type BrowserContext } from '@playwright/test';
import { E2E_VAULT_ORIGIN } from './origins';

// No real tokens and no network to github.com: GitHub is stubbed for the whole browser context.
const KEY = 'github_pat_11E2ETESTKEY0_abcdefghijklmnop';
const PASS = 'a long passphrase for the tests';
const config = (githubApp: boolean) => ({ githubApp, appSlug: githubApp ? 'reviewmd-e2e' : null, vaultOrigin: E2E_VAULT_ORIGIN });

const VIEWER = { viewer: { login: 'octo-e2e', databaseId: 1, avatarUrl: 'https://example.invalid/a.png' } };
// What the keys page asks about the open PR, to check the key can see it.
const PULL_REQUEST = {
  repository: {
    isArchived: false,
    pullRequest: {
      id: 'PR_1', title: 'A change', state: 'OPEN', isDraft: false, locked: false, isCrossRepository: false, viewerDidAuthor: false,
      headRefName: 'topic', headRefOid: 'a'.repeat(40), baseRefOid: 'b'.repeat(40), headRef: { id: 'REF_1' },
      headRepository: { name: 'docs', owner: { login: 'acme' } }, author: { login: 'octo-e2e' },
      reviews: { nodes: [] }, reviewRequests: { nodes: [] }, comments: { nodes: [] }, assignees: { nodes: [] },
    },
  },
};

async function stubGitHub(context: BrowserContext): Promise<void> {
  // Any other github.com host is refused, so a stray request fails loudly instead of reaching the network.
  await context.route(/github(usercontent)?.com/, (route) => route.abort());
  // Routes added later win, so this stub still takes api.github.com's requests.
  await context.route('https://api.github.com/**', async (route) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    return route.fulfill({
      status: 200,
      headers: { ...cors, 'content-type': 'application/json' },
      body: JSON.stringify({ data: (route.request().postData() ?? '').includes('RmdGetPullRequest') ? PULL_REQUEST : VIEWER }),
    });
  });
}

test('sign-in page: "Your own key" opens the vault keys window, which closes itself, and the app shows it is signed in', async ({ context, browserName }) => {
  test.fixme(browserName === 'webkit', "\"Your own key\" in WebKit: the vault frame's IndexedDB and BroadcastChannel are partitioned by the top-level origin, so it never sees the saved key (Task 25 R252)");
  await stubGitHub(context);
  const app = await context.newPage();
  await app.route('**/api/config', (route) => route.fulfill({ json: config(false) }));
  await app.route('**/api/session', (route) => route.fulfill({ status: 401, json: { code: 'signed_out', message: 'x', requestId: 'r' } }));
  await app.goto('/#/acme/docs/pull/1');

  const own = app.getByRole('button', { name: 'Your own key' });
  await expect(own).toBeVisible();
  await expect(app.locator('.host')).toHaveText(new URL(E2E_VAULT_ORIGIN).host);

  const popupPromise = context.waitForEvent('page');
  await own.click();
  const keys = await popupPromise;
  // the asset server may redirect /keys.html to /keys; the hash survives
  await expect(keys).toHaveURL(/#from=app&owner=acme&pr=acme\/docs\/1$/);
  expect(new URL(keys.url()).origin).toBe(E2E_VAULT_ORIGIN);
  await keys.locator('input[name="storage"][value="passphrase"]').check();
  await keys.locator('input[name="passphrase"]').fill(PASS);
  await keys.locator('input[name="passphrase2"]').fill(PASS);
  await keys.locator('form[data-form="setup"] button[type="submit"]').click();
  await expect(keys.locator('[data-form="add-key"]')).toBeVisible();
  // The key window was opened for acme from the PR, so saving acme's key closes it.
  const closed = keys.waitForEvent('close');
  await keys.locator('input[name="owner"]').fill('acme');
  await keys.locator('input[name="key"]').fill(KEY);
  await keys.locator('[data-form="add-key"] [data-act="add-key"]').click();
  await closed;

  await expect(app.locator('[data-role="who"]')).toContainText('Signed in with your own key');
  await expect(app.locator('[data-role="who"]')).toContainText('octo-e2e');
  expect(await app.evaluate(() => localStorage.getItem('rmd:mode'))).toBe('vault');
  // nothing secret is kept by the app
  expect(await app.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(KEY);
});

test('"Sign in with GitHub" is offered, as a plain link, only when /api/config says it works', async ({ page }) => {
  await page.route('**/api/session', (route) => route.fulfill({ status: 401, json: { code: 'signed_out', message: 'x', requestId: 'r' } }));
  await page.route('**/api/config', (route) => route.fulfill({ json: config(true) }));
  await page.goto('/#/acme/docs/pull/1');
  const link = page.getByRole('link', { name: 'Sign in with GitHub' });
  await expect(link).toHaveAttribute('href', `/api/auth/login?returnTo=${encodeURIComponent('/#/acme/docs/pull/1')}`);
});

test('"Sign in with GitHub" is hidden when /api/config says githubApp is false', async ({ page }) => {
  await page.route('**/api/session', (route) => route.fulfill({ status: 401, json: { code: 'signed_out', message: 'x', requestId: 'r' } }));
  await page.route('**/api/config', (route) => route.fulfill({ json: config(false) }));
  const answered = page.waitForResponse('**/api/config');
  await page.goto('/');
  await answered;
  await expect(page.getByRole('button', { name: 'Your own key' })).toBeVisible();
  await expect(page.getByText('Sign in with GitHub')).toHaveCount(0);
});

test('"Sign in with GitHub" is hidden when /api/config fails', async ({ page }) => {
  await page.route('**/api/session', (route) => route.fulfill({ status: 401, json: { code: 'signed_out', message: 'x', requestId: 'r' } }));
  await page.route('**/api/config', (route) => route.abort());
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Your own key' })).toBeVisible();
  await expect(page.getByText('Sign in with GitHub')).toHaveCount(0);
});

test('a ?signin= code shows a plain sentence and is removed from the address, keeping the hash', async ({ page }) => {
  await page.route('**/api/session', (route) => route.fulfill({ status: 401, json: { code: 'signed_out', message: 'x', requestId: 'r' } }));
  await page.route('**/api/config', (route) => route.fulfill({ json: config(false) }));
  await page.goto('/?signin=cancelled#/acme/docs/pull/1');
  await expect(page.getByRole('alert')).toContainText('Sign-in was cancelled');
  await expect.poll(() => new URL(page.url()).search).toBe('');
  expect(new URL(page.url()).hash).toBe('#/acme/docs/pull/1');
});

test('a sign-in check that fails is "couldn\'t check", not signed out', async ({ page }) => {
  await page.route('**/api/session', (route) => route.fulfill({ status: 500, json: {} }));
  await page.goto('/');
  await expect(page.getByText(/check your sign-in/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Your own key' })).toHaveCount(0);
});

test('the theme choice applies at once and survives a reload', async ({ page }) => {
  await page.route('**/api/session', (route) => route.fulfill({ status: 401, json: { code: 'signed_out', message: 'x', requestId: 'r' } }));
  await page.goto('/');
  await page.getByLabel('Theme').selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

// F-6 and F-7. The sign-in is faked per page (each page's /api/session answers for its own account), so two tabs of one
// browser can show two accounts, as they would after one tab signed out and in again as someone else.
const session = (uid: number, login: string) => ({ login, uid, exp: Date.now() + 6 * 3600_000, gen: 1 });

test('another tab signing in with a different GitHub account stops this one before it acts as that account', async ({ context }) => {
  const first = await context.newPage();
  await first.route('**/api/session', (route) => route.fulfill({ json: session(7, 'alice-e2e') }));
  await first.goto('/');
  await expect(first.locator('[data-role="who"]')).toHaveText('Signed in as alice-e2e');
  const authCalls: string[] = [];
  first.on('request', (r) => { if (new URL(r.url()).pathname.startsWith('/api/auth/')) authCalls.push(r.url()); });

  const second = await context.newPage();
  await second.route('**/api/session', (route) => route.fulfill({ json: session(8, 'bob-e2e') }));
  await second.goto('/');
  await expect(second.locator('[data-role="who"]')).toHaveText('Signed in as bob-e2e');

  await expect(first.getByRole('alert')).toContainText('Another Review-MD tab signed in with a different GitHub account');
  await expect(first.locator('[data-role="who"]')).toHaveCount(0);
  // The sign-in page asks the real Worker's /api/config, which now runs the same request checks as every /api route (F-30).
  await expect(first.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
  expect(authCalls).toEqual([]); // it signed nobody out: the cookies are the other tab's now
  await expect(second.locator('[data-role="who"]')).toHaveText('Signed in as bob-e2e');

  // A tab opened later for the same account as the second leaves the second alone.
  const third = await context.newPage();
  await third.route('**/api/session', (route) => route.fulfill({ json: session(8, 'bob-e2e') }));
  await third.goto('/');
  await expect(third.locator('[data-role="who"]')).toHaveText('Signed in as bob-e2e');
  await expect(second.locator('[data-role="who"]')).toHaveText('Signed in as bob-e2e');
});

test('signing out in one tab signs the other tabs out too', async ({ context }) => {
  const pages = [await context.newPage(), await context.newPage()];
  for (const page of pages) {
    await page.route('**/api/session', (route) => route.fulfill({ json: session(7, 'alice-e2e') }));
    await page.route('**/api/auth/logout', (route) => route.fulfill({ status: 204, body: '' }));
    await page.goto('/');
    await expect(page.locator('[data-role="who"]')).toHaveText('Signed in as alice-e2e');
  }
  const [stays, leaves] = pages as [typeof pages[0], typeof pages[0]];
  const outFromStays: string[] = [];
  stays.on('request', (r) => { if (new URL(r.url()).pathname.startsWith('/api/auth/')) outFromStays.push(r.url()); });
  await leaves.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(leaves.locator('[data-role="who"]')).toHaveCount(0);
  await expect(stays.getByRole('alert')).toHaveText('You signed out of Review-MD in another tab.');
  await expect(stays.locator('[data-role="who"]')).toHaveCount(0);
  expect(outFromStays).toEqual([]);
});

test('"Sign out everywhere" that GitHub did not confirm says so, with a link to remove the access by hand', async ({ page }) => {
  await page.route('**/api/session', (route) => route.fulfill({ json: session(7, 'alice-e2e') }));
  let named: string | undefined;
  await page.route('**/api/auth/logout-everywhere', (route) => {
    named = route.request().headers()['x-rmd-uid'];
    return route.fulfill({ json: { revoked: false } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign out everywhere' }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText("You're signed out on this device, but GitHub didn't confirm");
  await expect(alert.getByRole('link', { name: 'https://github.com/settings/apps/authorizations' })).toHaveAttribute('href', 'https://github.com/settings/apps/authorizations');
  await expect(page.locator('[data-role="who"]')).toHaveCount(0);
  expect(named).toBe('7');
});
