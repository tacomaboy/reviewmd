/// <reference lib="dom" />
import { expect, test, type Page } from '@playwright/test';
import { E2E_VAULT_ORIGIN } from './origins';
import { OWN_KEY_PASSPHRASE, signInWithOwnKey, unlockOwnKeys } from './own-key';

// "Your own key" across sign-out, erase and reload (final review F-4, F-5, F-8, F-23; rulings R260, R261).

const who = (app: Page) => app.locator('[data-role="who"]');

async function openPr(app: Page): Promise<void> {
  await app.getByLabel('Paste a pull request link').fill('acme/docs#1');
  await app.getByRole('button', { name: 'Open' }).click();
  await expect(app.getByRole('heading', { level: 1 })).toContainText('Rewrite the contributor guide');
}

const storedFor = (app: Page) => app.evaluate(() => Object.keys(localStorage).filter((k) => k !== 'rmd:theme').sort());

test.describe('your own key', () => {
  test('F-5: Sign out locks the keys, so the next person to choose "Your own key" meets the locked screen', async ({ context }) => {
    const { app } = await signInWithOwnKey(context);
    await openPr(app);

    const popup = context.waitForEvent('page');
    await app.getByRole('button', { name: 'Sign out', exact: true }).click();
    const keys = await popup;
    expect(keys.url()).toBe(`${E2E_VAULT_ORIGIN}/keys.html#from=app&signout=1`);
    await expect(app.getByRole('alert')).toHaveText("You're signed out and your keys are locked. To also erase the keys saved on this device, answer Yes in the Keys window.");
    // The Keys window asks about erasing, over the locked screen. Opening it erased nothing (R71).
    await expect(keys.getByRole('dialog')).toContainText('You signed out of Review-MD, and your keys are locked.');
    await expect(keys.locator('form[data-form="unlock"]')).toBeVisible();
    // The person walks away without answering.
    await keys.close();

    // Someone else, same browser: the keys are locked, and nothing of the last person's shows.
    const again = context.waitForEvent('page');
    await app.getByRole('button', { name: 'Your own key' }).click();
    const keys2 = await again;
    await expect(keys2.locator('form[data-form="unlock"]')).toBeVisible();
    await expect(keys2.locator('[data-form="add-key"]')).toHaveCount(0);
    await expect(keys2.getByRole('dialog')).toHaveCount(0); // only Sign out asks about erasing
    await expect(app.getByText('Your keys are locked.', { exact: true })).toBeVisible();
    await expect(app.locator('.recent')).toHaveCount(0);
    await expect(app.getByRole('heading', { level: 1, name: /Rewrite the contributor guide/ })).toHaveCount(0);

    // The owner of the keys can still come back: the saved key was kept.
    await keys2.locator('form[data-form="unlock"] input[name="passphrase"]').fill(OWN_KEY_PASSPHRASE);
    await keys2.locator('form[data-form="unlock"] button[type="submit"]').click();
    await expect(who(app)).toContainText('Signed in with your own key');
  });

  test('F-5: answering "No" in the Keys window keeps the saved keys, locked; "Yes" erases them', async ({ context }) => {
    const { app } = await signInWithOwnKey(context);
    const popup = context.waitForEvent('page');
    await app.getByRole('button', { name: 'Sign out', exact: true }).click();
    const keys = await popup;
    const closed = keys.waitForEvent('close');
    // "No" closes the window inside its own click. Firefox's automation waits for the page to confirm the click, and the
    // window can close first; the click then reports the page closed, which is the outcome this step expects.
    await keys.locator('[data-act="confirm-no"]').click().catch((e: Error) => {
      if (!/Target page, context or browser has been closed/.test(e.message)) throw e;
    });
    await closed;

    const again = context.waitForEvent('page');
    await app.getByRole('button', { name: 'Your own key' }).click();
    const keys2 = await again;
    await expect(keys2.locator('form[data-form="unlock"]')).toBeVisible();
    await keys2.close();

    // Signing out again and answering "Yes" erases: the Keys page then offers a fresh setup.
    const third = context.waitForEvent('page');
    await app.getByRole('button', { name: 'Sign out', exact: true }).click();
    const keys3 = await third;
    const closed3 = keys3.waitForEvent('close');
    await keys3.getByRole('button', { name: 'Yes, erase my keys' }).click();
    await closed3;
    const fourth = context.waitForEvent('page');
    await app.getByRole('button', { name: 'Your own key' }).click();
    const keys4 = await fourth;
    await expect(keys4.locator('form[data-form="setup"]')).toBeVisible();
  });

  test('F-8: erasing the keys in the Keys window signs the app out and clears its recent pull requests and settings', async ({ context }) => {
    const { app } = await signInWithOwnKey(context);
    await openPr(app);
    await expect.poll(() => storedFor(app)).toEqual(expect.arrayContaining(['rmd:mode', 'rmd:recent:vault']));

    const popup = context.waitForEvent('page');
    await app.getByRole('button', { name: 'Keys', exact: true }).click();
    const keys = await popup;
    await keys.locator('[data-act="sign-out"]').click();
    await keys.locator('[data-act="confirm-yes"]').click();
    await expect(keys.locator('form[data-form="setup"]')).toBeVisible();

    await expect(app.getByRole('alert')).toHaveText("Your keys were erased from this device, so you're signed out.");
    await expect(app.getByRole('button', { name: 'Your own key' })).toBeVisible();
    await expect(who(app)).toHaveCount(0);
    await expect(app.getByRole('heading', { level: 1, name: /Rewrite the contributor guide/ })).toHaveCount(0);
    expect(await storedFor(app)).toEqual([]);
  });

  test('R261: reloading the only Review-MD tab locks the keys; unlocking brings the pull request back', async ({ context }) => {
    const { app } = await signInWithOwnKey(context);
    await openPr(app);
    await app.reload();
    await unlockOwnKeys(context, app);
    await expect(app.getByRole('heading', { level: 1 })).toContainText('Rewrite the contributor guide');
    // The recent list was the person's own and is still there: locking is not signing out.
    expect(await storedFor(app)).toEqual(expect.arrayContaining(['rmd:mode', 'rmd:recent:vault']));
  });
});

test('F-23: in Safari the "Your own key" choice says it does not work there yet; other browsers show no note', async ({ page, browserName }) => {
  await page.route('**/api/config', (route) => route.fulfill({ json: { githubApp: true, appSlug: 'x', vaultOrigin: E2E_VAULT_ORIGIN } }));
  await page.route('**/api/session', (route) => route.fulfill({ status: 401, json: { code: 'signed_out', message: 'x', requestId: 'r' } }));
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
  const note = page.locator('[data-role="webkit-note"]');
  if (browserName === 'webkit') {
    await expect(note).toHaveText('"Your own key" does not work in Safari, or in any browser on iPhone and iPad, yet. Use Chrome, Edge or Firefox on a computer instead, or choose "Sign in with GitHub".');
  } else {
    await expect(note).toHaveCount(0);
  }
});
