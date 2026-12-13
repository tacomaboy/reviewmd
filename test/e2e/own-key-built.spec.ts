/// <reference lib="dom" />
import { expect, test } from '@playwright/test';
import { serveBuilt, serveBuiltVault } from './built-app';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './origins';
import { signInWithOwnKey } from './own-key';

// F-54: "your own key" as shipped. The built app (dist/client) and the built vault (dist/vault, which global-setup.ts
// builds) are served at their own addresses with the headers their builds wrote, so every page runs under its real
// policy: the app's two, the gateway frame's, and the Keys window's. A weakened or broken policy shows up as a violation.

test('"your own key" under the built app and vault and their real headers: a key is saved, a pull request opens, and no policy is broken', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', '"your own key" runs in Chromium here (WebKit partitions the vault frame; Firefox is untested)');
  // Every policy violation in every document (the app page, the gateway frame, the Keys window), as it happens.
  const violations: string[] = [];
  await context.exposeFunction('__rmdViolation', (text: string) => { violations.push(text); });
  await context.addInitScript(() => {
    const report = (window as unknown as { __rmdViolation(text: string): void }).__rmdViolation;
    document.addEventListener('securitypolicyviolation', (e) => {
      report(`${location.origin}${location.pathname} ${e.disposition} ${e.effectiveDirective} ${e.blockedURI}`);
    }, true);
  });
  const app = await serveBuilt(context);
  const vault = await serveBuiltVault(context);

  const { app: page, mock } = await signInWithOwnKey(context);
  // A hash change, not a reload: reloading the only Review-MD tab locks the keys (R261).
  await page.evaluate(() => { location.hash = '#/acme/docs/pull/1?file=docs%2Fspec.md'; });
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Rewrite the contributor guide');
  await expect(page.locator('[data-role="doc-body"]').getByRole('heading', { name: 'Review spec' })).toBeVisible();
  expect(mock.requests.filter((r) => r.op === 'getPullRequest' && r.status === 200)).not.toHaveLength(0);

  // Both builds were really served: the app's bundled scripts, and the vault's two pages and theirs.
  expect(app.requests.some((p) => p.startsWith('/assets/') && p.endsWith('.js'))).toBe(true);
  expect(vault.requests).toEqual(expect.arrayContaining(['/keys.html', '/gateway.html']));
  expect(vault.requests.some((p) => p.startsWith('/assets/') && p.endsWith('.js'))).toBe(true);
  // The policies the browser was given are the built ones (spot check: the vault frame may be framed only by the app).
  const gateway = page.frames().find((f) => f.url().startsWith(`${E2E_VAULT_ORIGIN}/gateway.html`));
  expect(gateway, 'the gateway frame is open').toBeTruthy();

  expect(violations).toEqual([]);
  // Reports already delivered (a Worker's violations reach only the report collectors, never the page's listener).
  expect(app.reports).toEqual([]);
  expect(vault.reports).toEqual([]);
  expect(new URL(page.url()).origin).toBe(E2E_APP_ORIGIN);
});
