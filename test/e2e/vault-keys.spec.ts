/// <reference lib="dom" />
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './origins';

// No real tokens and no network to github.com: GitHub is stubbed for the whole browser context.
const KEY = 'github_pat_11E2ETESTKEY0_abcdefghijklmnop';
const PASS = 'a long passphrase for the tests';
const KEYS_URL = `${E2E_VAULT_ORIGIN}/keys.html`;

type Seen = { auth: string | null; query: string };

async function stubGitHub(context: BrowserContext): Promise<Seen[]> {
  const seen: Seen[] = [];
  // Anything else on github.com or its image host is refused, so a stray request fails loudly instead of reaching the network.
  await context.route(/github(usercontent)?.com/, (route) => route.abort());
  // Routes added later win, so the api.github.com stub below still takes its own requests.
  await context.route('https://api.github.com/**', async (route) => {
    const req = route.request();
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const auth = await req.headerValue('authorization');
    const body = req.postData() ?? '';
    seen.push({ auth, query: body.includes('RmdGetViewer') ? 'getViewer' : 'other' });
    return route.fulfill({
      status: 200,
      headers: { ...cors, 'content-type': 'application/json' },
      body: JSON.stringify({ data: { viewer: { login: 'octo-e2e', databaseId: 1, avatarUrl: 'https://example.invalid/a.png' } } }),
    });
  });
  return seen;
}

async function virtualAuthenticator(page: Page, hasPrf: boolean): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal',
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
      hasPrf,
    },
  });
}

/** An app page with the vault gateway mounted; every event the gateway reports is collected on `window.events`. */
async function appWithGateway(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto('/');
  await page.evaluate(async ({ vault, app }) => {
    const specifier = '/src/gateway/vault-client.ts';
    const mod = await import(/* @vite-ignore */ specifier);
    const gw = await mod.createVaultGateway({ vaultOrigin: vault, appOrigin: app, mount: document.body });
    const w = window as unknown as { gw: { onEvent(cb: (e: string) => void): void }; events: string[] };
    w.gw = gw;
    w.events = [];
    gw.onEvent((e: string) => w.events.push(e));
  }, { vault: E2E_VAULT_ORIGIN, app: E2E_APP_ORIGIN });
  return page;
}

const events = (app: Page) => app.evaluate(() => (window as unknown as { events: string[] }).events);
const clearEvents = (app: Page) => app.evaluate(() => { (window as unknown as { events: string[] }).events.length = 0; });
const viewerFor = (app: Page, owner: string) =>
  app.evaluate(
    (o) => (window as unknown as { gw: { call(r: unknown): Promise<{ ok: boolean; data?: { login: string }; error?: { code: string } }> } }).gw.call({ op: 'getViewer', pr: { owner: o, repo: 'docs', number: 1 }, vars: {} }),
    owner,
  );

async function addKey(keys: Page, owner: string): Promise<void> {
  await keys.locator('input[name="owner"]').fill(owner);
  await keys.locator('input[name="key"]').fill(KEY);
  await keys.locator('[data-form="add-key"] [data-act="add-key"]').click();
  await expect(keys.locator('[data-role="message"]')).toContainText(`Saved your key for ${owner}`);
  await expect(keys.locator('input[name="key"]')).toHaveValue('');
}

test('passkey: set up, add a key, lock, unlock with the passkey, and the app hears unlocked', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', 'the CDP virtual authenticator is Chromium-only');
  const seen = await stubGitHub(context);
  const app = await appWithGateway(context);
  const keys = await context.newPage();
  await virtualAuthenticator(keys, true);
  await keys.goto(KEYS_URL);

  await expect(keys.locator('input[name="storage"][value="passkey"]')).toBeChecked();
  await keys.locator('form[data-form="setup"] button[type="submit"]').click();
  await expect(keys.locator('[data-form="add-key"]')).toBeVisible();
  await addKey(keys, 'acme');
  expect(seen.at(-1)).toEqual({ auth: `Bearer ${KEY}`, query: 'getViewer' });
  await expect(keys.locator('[data-role="owners"]')).toContainText('octo-e2e');

  await keys.locator('[data-act="lock"]').click();
  await expect(keys.locator('[data-act="unlock-passkey"]')).toBeVisible();
  await expect.poll(() => events(app)).toContain('locked');
  expect((await viewerFor(app, 'acme')).error?.code).toBe('locked');

  await clearEvents(app);
  await keys.locator('[data-act="unlock-passkey"]').click();
  await expect(keys.locator('[data-form="add-key"]')).toBeVisible();
  await expect.poll(() => events(app)).toContain('unlocked');
  // the saved key decrypts again with the passkey
  const res = await viewerFor(app, 'acme');
  expect(res).toMatchObject({ ok: true, data: { login: 'octo-e2e' } });
});

test('a device without PRF falls back to passphrase setup with a plain explanation', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', 'the CDP virtual authenticator is Chromium-only');
  await stubGitHub(context);
  const keys = await context.newPage();
  await virtualAuthenticator(keys, false);
  await keys.goto(KEYS_URL);

  await keys.locator('form[data-form="setup"] button[type="submit"]').click(); // passkey is still the default
  await expect(keys.locator('[data-role="message"]')).toContainText("can't unlock with a passkey");
  await expect(keys.locator('input[name="storage"][value="passphrase"]')).toBeChecked();
  await expect(keys.locator('input[name="storage"][value="passkey"]')).toBeDisabled();

  await keys.locator('input[name="passphrase"]').fill(PASS);
  await keys.locator('input[name="passphrase2"]').fill(PASS);
  await keys.locator('form[data-form="setup"] button[type="submit"]').click();
  await expect(keys.locator('[data-form="add-key"]')).toBeVisible();
});

test('R261: the unlock is shared in memory between vault pages, survives a reload while another is open, is never stored, and ends when the last one closes', async ({ context, browserName }) => {
  test.fixme(browserName === 'webkit', "\"Your own key\" in WebKit: the vault frame's IndexedDB and BroadcastChannel are partitioned by the top-level origin, so it never sees the saved key (Task 25 R252)");
  await stubGitHub(context);
  const app = await appWithGateway(context);
  const keys = await context.newPage();
  await keys.goto(KEYS_URL);

  await keys.locator('input[name="storage"][value="passphrase"]').check();
  await keys.locator('input[name="passphrase"]').fill(PASS);
  await keys.locator('input[name="passphrase2"]').fill(PASS);
  await keys.locator('form[data-form="setup"] button[type="submit"]').click();
  await expect(keys.locator('[data-form="add-key"]')).toBeVisible();
  await addKey(keys, 'acme');

  // The working key is a non-extractable CryptoKey held only in memory (F-4). The reloaded Keys page starts with
  // nothing and gets it from the app tab's vault frame, over the vault's own channel.
  await keys.reload();
  await expect(keys.locator('[data-form="add-key"]')).toBeVisible();
  await expect(keys.locator('form[data-form="unlock"]')).toHaveCount(0);
  await expect(keys.locator('[data-role="owners"]')).toContainText('acme');
  expect(await viewerFor(app, 'acme')).toMatchObject({ ok: true, data: { login: 'octo-e2e' } });

  // Nothing derived from the key is in any storage of the vault origin: no "unlocked" record, and only the times of
  // recent changes in localStorage.
  const stored = await keys.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('reviewmd-vault');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(new Error('open failed'));
    });
    const stores = [...db.objectStoreNames].sort();
    db.close();
    return { stores, local: Object.keys(localStorage).filter((k) => k !== 'rmd-vault-writes'), session: Object.keys(sessionStorage) };
  });
  expect(stored).toEqual({ stores: ['config', 'tokens'], local: [], session: [] });

  // The other way round: the app tab reloads while the Keys window is open, and its new frame gets the key from it.
  await app.close();
  const app2 = await appWithGateway(context);
  expect(await viewerFor(app2, 'acme')).toMatchObject({ ok: true, data: { login: 'octo-e2e' } });

  // Every vault page closed: the key is gone, and the next page asks to unlock. The saved key is still there.
  await app2.close();
  await keys.close();
  const later = await context.newPage();
  await later.goto(KEYS_URL);
  await expect(later.locator('form[data-form="unlock"]')).toBeVisible();
  const app3 = await appWithGateway(context);
  expect((await viewerFor(app3, 'acme')).error?.code).toBe('locked');
  await later.locator('form[data-form="unlock"] input[name="passphrase"]').fill(PASS);
  await later.locator('form[data-form="unlock"] button[type="submit"]').click();
  await expect(later.locator('[data-role="owners"]')).toContainText('acme');
  await expect.poll(async () => (await viewerFor(app3, 'acme')).ok).toBe(true);
});

test('F-26: the Keys page refuses to work inside a frame, even one on the app', async ({ page }) => {
  await page.goto('/');
  await page.evaluate((url) => {
    const frame = document.createElement('iframe');
    frame.src = url;
    frame.title = 'framed keys page';
    document.body.append(frame);
  }, KEYS_URL);
  const framed = page.frameLocator('iframe[title="framed keys page"]');
  await expect(framed.locator('#app')).toHaveText('This page only works in its own window.');
  await expect(framed.locator('form, button, input')).toHaveCount(0);
});

test('F-23: opened from the app in Safari the Keys page says saved keys do not reach Review-MD; other browsers show no note', async ({ context, browserName }) => {
  const keys = await context.newPage();
  await keys.goto(`${KEYS_URL}#from=app`);
  await expect(keys.locator('form[data-form="setup"]')).toBeVisible();
  const note = keys.locator('[data-role="webkit-note"]');
  if (browserName === 'webkit') {
    await expect(note).toHaveText('Keys saved here do not reach Review-MD in Safari, or in any browser on iPhone and iPad, yet. Use Chrome, Edge or Firefox on a computer instead.');
  } else {
    await expect(note).toHaveCount(0);
  }
});

test('the page the app opens closes itself after a successful unlock', async ({ context, browserName }) => {
  test.fixme(browserName === 'webkit', "\"Your own key\" in WebKit: the vault frame's IndexedDB and BroadcastChannel are partitioned by the top-level origin, so it never sees the saved key (Task 25 R252)");
  await stubGitHub(context);
  const app = await appWithGateway(context);
  const keys = await context.newPage();
  await keys.goto(KEYS_URL);
  await keys.locator('input[name="storage"][value="passphrase"]').check();
  await keys.locator('input[name="passphrase"]').fill(PASS);
  await keys.locator('input[name="passphrase2"]').fill(PASS);
  await keys.locator('form[data-form="setup"] button[type="submit"]').click();
  await expect(keys.locator('[data-form="add-key"]')).toBeVisible();
  await keys.locator('[data-act="lock"]').click();
  await expect(keys.locator('form[data-form="unlock"]')).toBeVisible();
  await keys.close();

  // opened by the app, as the real "Add a key" button does
  const popupPromise = app.waitForEvent('popup');
  await app.evaluate((vault) => { window.open(`${vault}/keys.html#from=app&owner=acme`, '_blank'); }, E2E_VAULT_ORIGIN);
  const popup = await popupPromise;
  await popup.locator('input[name="passphrase"]').fill('not the passphrase');
  await popup.locator('form[data-form="unlock"] button[type="submit"]').click();
  await expect(popup.locator('[data-role="message"]')).toBeVisible();
  expect(popup.isClosed()).toBe(false);

  await clearEvents(app);
  const closed = popup.waitForEvent('close');
  await popup.locator('input[name="passphrase"]').fill(PASS);
  await popup.locator('form[data-form="unlock"] button[type="submit"]').click();
  await closed;
  await expect.poll(() => events(app)).toContain('unlocked');
});

// The dev server does not apply _headers, so enforce the vault's real policy (from its template) on the document.
function vaultCsp(): string {
  const t = readFileSync('vault/public/_headers.template', 'utf8');
  const m = /Content-Security-Policy:\s*(.+)/.exec(t);
  if (!m) throw new Error('no CSP in the vault headers template');
  return m[1]!.trim().replace('{{APP_ORIGIN}}', E2E_APP_ORIGIN);
}

test('the keys page works under the vault CSP: no inline script, style or handler is blocked', async ({ context }) => {
  const csp = vaultCsp();
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("style-src 'self'");
  await context.route(/\/keys(\.html)?(\?|$)/, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), 'content-security-policy': csp } });
  });
  const keys = await context.newPage();
  const violations: string[] = [];
  // connect-src is left out: the dev server's hot-reload socket is not part of what ships.
  keys.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text()) && !/connect-src|WebSocket|ws:/i.test(m.text())) violations.push(m.text()); });
  await keys.goto(KEYS_URL);
  await expect(keys.locator('form[data-form="setup"]')).toBeVisible();
  const styled = await keys.evaluate(() => getComputedStyle(document.querySelector('h1')!).fontSize);
  expect(styled).toBe('22.4px'); // keys.css really applied (1.4rem)
  await keys.locator('input[name="storage"][value="passphrase"]').check();
  await keys.locator('input[name="passphrase"]').fill(PASS);
  await keys.locator('input[name="passphrase2"]').fill(PASS);
  await keys.locator('form[data-form="setup"] button[type="submit"]').click();
  await expect(keys.locator('[data-form="add-key"]')).toBeVisible();
  expect(violations).toEqual([]);
});

test('the app opens keys.html with #from=app and the page closes itself after unlock; /keys is not served (R208)', async ({ context }) => {
  await stubGitHub(context);
  const app = await appWithGateway(context);
  const keys = await context.newPage();
  await keys.goto(KEYS_URL);
  await keys.locator('input[name="storage"][value="passphrase"]').check();
  await keys.locator('input[name="passphrase"]').fill(PASS);
  await keys.locator('input[name="passphrase2"]').fill(PASS);
  await keys.locator('form[data-form="setup"] button[type="submit"]').click();
  await expect(keys.locator('[data-form="add-key"]')).toBeVisible();
  await keys.locator('[data-act="lock"]').click();
  await expect(keys.locator('form[data-form="unlock"]')).toBeVisible();
  await keys.close();

  const popupPromise = app.waitForEvent('popup');
  // R208: the vault serves each page at its one exact path (html_handling "none"); /keys is a plain 404, not a redirect.
  expect((await context.request.get(`${E2E_VAULT_ORIGIN}/keys`, { maxRedirects: 0 })).status()).toBe(404);
  await app.evaluate((vault) => { window.open(`${vault}/keys.html#from=app&owner=acme`, '_blank'); }, E2E_VAULT_ORIGIN);
  const popup = await popupPromise;
  await expect(popup.locator('form[data-form="unlock"]')).toBeVisible();
  const closed = popup.waitForEvent('close');
  await popup.locator('input[name="passphrase"]').fill(PASS);
  await popup.locator('form[data-form="unlock"] button[type="submit"]').click();
  await closed;
});
