import { expect, test } from '@playwright/test';

test('the app page loads', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle('ReviewMD');
  await expect(page.locator('#root')).toBeAttached();
});

test('the vault keys page loads', async ({ page }) => {
  const response = await page.goto('http://localhost:5174/keys.html');
  expect(response?.status()).toBe(200);
});
