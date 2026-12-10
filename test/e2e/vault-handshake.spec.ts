/// <reference lib="dom" />
import { chromium, expect, test } from '@playwright/test';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './origins';

// The app's dev server serves /src/*, so the page can load the real vault client.
async function withGateway<T>(page: import('@playwright/test').Page, body: string): Promise<T> {
  await page.goto('/');
  return page.evaluate(
    async ({ vault, app, body: code }) => {
      const specifier = '/src/gateway/vault-client.ts'; // served by the app's dev server
      const mod = await import(/* @vite-ignore */ specifier);
      const gw = await mod.createVaultGateway({ vaultOrigin: vault, appOrigin: app, mount: document.body });
      (window as unknown as { gw: unknown }).gw = gw;
      return new Function('gw', `return (async () => { ${code} })()`)(gw);
    },
    { vault: E2E_VAULT_ORIGIN, app: E2E_APP_ORIGIN, body },
  ) as Promise<T>;
}

test('the app and the vault frame complete the handshake and answer status', async ({ page }) => {
  const status = await withGateway<unknown>(page, 'return await gw.status();');
  expect(status).toEqual({ locked: false, configured: false, owners: [] });
});

test('an op with no key answers locked, naming the owner, and no token travels', async ({ page }) => {
  const res = await withGateway<{ ok: boolean; error: { code: string; owner?: string } }>(
    page,
    "return await gw.call({ op: 'getViewer', pr: { owner: 'acme', repo: 'docs', number: 1 }, vars: {} });",
  );
  expect(res.ok).toBe(false);
  expect(res.error).toMatchObject({ code: 'locked', owner: 'acme' });
});

test('the hidden iframe is mounted as specified', async ({ page }) => {
  await withGateway(page, 'return 1;');
  const iframe = page.locator('iframe[title="Review-MD key vault"]');
  await expect(iframe).toHaveAttribute('src', `${E2E_VAULT_ORIGIN}/gateway.html`);
  await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin');
  await expect(iframe).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(iframe).toBeHidden();
});

test('openKeys opens the vault keys page with from=app', async ({ page }) => {
  await withGateway(page, 'return 1;');
  const popup = page.waitForEvent('popup');
  await page.evaluate(() => {
    const b = document.createElement('button');
    b.id = 'k';
    b.textContent = 'keys';
    b.onclick = () => (window as unknown as { gw: { openKeys(o?: { owner?: string }): void } }).gw.openKeys({ owner: 'acme' });
    document.body.append(b);
  });
  await page.click('#k');
  const p = await popup;
  await p.waitForLoadState();
  // the asset server may redirect /keys.html to /keys; the hash survives
  expect([`${E2E_VAULT_ORIGIN}/keys.html#from=app&owner=acme`, `${E2E_VAULT_ORIGIN}/keys#from=app&owner=acme`]).toContain(p.url());
});

// A made-up page on another localhost port frames the vault. Chrome's local-network check would otherwise refuse
// to load the frame at all, which would make the silence below prove nothing, so this one test launches its own browser with that check off.
test('a page on another origin that frames gateway.html gets nothing back', async () => {
  const browser = await chromium.launch({ args: ['--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests'] });
  try {
  const page = await browser.newPage();
  await page.route('http://localhost:5999/', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>x</title>' }));
  await page.goto('http://localhost:5999/');
  const heard = await page.evaluate(async (vault) => {
    const frame = document.createElement('iframe');
    frame.src = `${vault}/gateway.html`;
    document.body.append(frame);
    await new Promise((r) => frame.addEventListener('load', r, { once: true }));
    const ch = new MessageChannel();
    const got: unknown[] = [];
    ch.port1.onmessage = (e) => got.push(e.data);
    window.addEventListener('message', (e) => got.push(e.data));
    frame.contentWindow!.postMessage({ type: 'rmd-port', v: 1 }, vault, [ch.port2]);
    ch.port1.postMessage({ id: 1, kind: 'status' });
    await new Promise((r) => setTimeout(r, 1000));
    return got;
  }, E2E_VAULT_ORIGIN);
  expect(heard).toEqual([]);

  // Positive control: the framed gateway really is running, so the silence above means something. A same-origin
  // channel inside the frame (Playwright can run code there) gets its own memory-token broadcast echoed back by a
  // running gateway on memSync, and nothing else would answer.
  const vaultFrame = page.frames().find((f) => f.url().startsWith(`${E2E_VAULT_ORIGIN}/gateway`));
  expect(vaultFrame).toBeDefined();
  const echoed = await vaultFrame!.evaluate(async () => {
    const ch = new BroadcastChannel('rmd-vault');
    const msg = { type: 'memToken', owner: 'control', login: 'ctl', kind: 'classic', token: 'ghp_CONTROL' };
    const got = new Promise<boolean>((resolve) => {
      ch.onmessage = (e) => { if (JSON.stringify(e.data) === JSON.stringify(msg)) resolve(true); };
      setTimeout(() => resolve(false), 3000);
    });
    ch.postMessage(msg);
    ch.postMessage({ type: 'memSync' });
    const ok = await got;
    ch.close();
    return ok;
  });
  expect(echoed).toBe(true);
  } finally {
    await browser.close();
  }
});
