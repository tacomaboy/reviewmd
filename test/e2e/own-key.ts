/// <reference lib="dom" />
import { expect, test, type BrowserContext, type Page, type Response } from '@playwright/test';
import { createMockGitHub, type MockGitHub } from '../mock-github/handlers.ts';
import { E2E_VAULT_ORIGIN } from './origins';
import { routeMockGitHub } from './mock-routes';

/** A made-up fine-grained key: nothing real ever sees it. The in-process mock takes it only for the owner it was saved for (F-56). */
export const OWN_KEY = 'github_pat_11E2ETESTKEY0_abcdefghijklmnop';
export const OWN_KEY_PASSPHRASE = 'a long passphrase for the tests';

export type OwnKeyOptions = {
  /** The owner the key is saved for. */
  owner?: string;
  /** F-56: keys the test saves later, by owner. The mock takes each key only for its owner, and OWN_KEY only for `owner`. */
  moreKeys?: Record<string, string>;
  /** Runs on the app page before its first navigation (for example `watch(page)`, which must be in place first). */
  prepare?: (app: Page) => Promise<void>;
};

/**
 * Mode 1 (your own key): the app, signed out, then one key saved in the Keys window. GitHub is the in-process mock, which
 * the vault frame reaches at api.github.com (routeMockGitHub). The app's own Worker is not used: /api/config says the
 * GitHub App is off, and /api/session says signed out. A caller that wants the built app under its real policy calls
 * `serveBuilt(context)` first; it serves only the app's pages, never /api/*, so the two routes below still apply.
 */
export async function signInWithOwnKey(context: BrowserContext, options: OwnKeyOptions = {}): Promise<{ app: Page; mock: MockGitHub; response: Response | null }> {
  test.fixme(context.browser()?.browserType().name() === 'webkit',
    "\"Your own key\" in WebKit: the vault frame's IndexedDB and BroadcastChannel are partitioned by the top-level origin, so it never sees the saved key (Task 25 R252)");
  const owner = options.owner ?? 'acme';
  const mock = createMockGitHub({ ownerTokens: { ...options.moreKeys, [owner]: OWN_KEY } });
  await routeMockGitHub(context, mock);
  const app = await context.newPage();
  await app.route('**/api/config', (route) => route.fulfill({ json: { githubApp: false, appSlug: null, vaultOrigin: E2E_VAULT_ORIGIN } }));
  await app.route('**/api/session', (route) => route.fulfill({ status: 401, json: { code: 'signed_out', message: 'x', requestId: 'r' } }));
  if (options.prepare) await options.prepare(app);
  const response = await app.goto('/');
  const popupPromise = context.waitForEvent('page');
  await app.getByRole('button', { name: 'Your own key' }).click();
  const keys = await popupPromise;
  await keys.locator('input[name="storage"][value="passphrase"]').check();
  await keys.locator('input[name="passphrase"]').fill(OWN_KEY_PASSPHRASE);
  await keys.locator('input[name="passphrase2"]').fill(OWN_KEY_PASSPHRASE);
  await keys.locator('form[data-form="setup"] button[type="submit"]').click();
  await expect(keys.locator('[data-form="add-key"]')).toBeVisible();
  await keys.locator('input[name="owner"]').fill(owner);
  await keys.locator('input[name="key"]').fill(OWN_KEY);
  await keys.locator('[data-form="add-key"] [data-act="add-key"]').click();
  await expect(keys.locator('[data-role="message"]')).toContainText(`Saved your key for ${owner}`);
  await keys.close();
  await expect(app.locator('[data-role="who"]')).toContainText('Signed in with your own key');
  return { app, mock, response };
}

/**
 * R261: the working key lives only in the memory of open vault pages, so reloading the only Review-MD tab (with no Keys
 * window open) locks. This unlocks again the way a person does: "Unlock your keys", the passphrase, and the Keys window
 * closes itself.
 */
export async function unlockOwnKeys(context: BrowserContext, app: Page): Promise<void> {
  await expect(app.getByText('Your keys are locked.', { exact: true })).toBeVisible();
  const popupPromise = context.waitForEvent('page');
  await app.getByRole('button', { name: 'Unlock your keys' }).click();
  const keys = await popupPromise;
  const closed = keys.waitForEvent('close');
  await keys.locator('form[data-form="unlock"] input[name="passphrase"]').fill(OWN_KEY_PASSPHRASE);
  await keys.locator('form[data-form="unlock"] button[type="submit"]').click();
  await closed;
  await expect(app.getByText('Your keys are locked.', { exact: true })).toHaveCount(0);
}
