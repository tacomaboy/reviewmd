import { expect, test } from '@playwright/test';
import { E2E_VAULT_ORIGIN } from './origins';

test('the app page loads', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle('Review-MD');
  await expect(page.locator('#root')).toBeAttached();
});

test('the vault keys page loads', async ({ page }) => {
  const response = await page.goto(`${E2E_VAULT_ORIGIN}/keys.html`);
  expect(response?.status()).toBe(200);
});
