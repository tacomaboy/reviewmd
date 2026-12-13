/// <reference lib="dom" />
import { expect, test, type Request } from '@playwright/test';
import { E2E_APP_ORIGIN } from './origins';
import { OWN_KEY, signInWithOwnKey } from './own-key';

// F-56: with keys for two owners, each pull request is read with its own owner's key (the mock answers 401 to any other
// key), and neither key ever reaches the app: not in a request the browser sends anywhere but GitHub, not in a message the
// app's page sends or receives, and not in the app's storage.

const OUTSIDER_KEY = 'github_pat_11E2EOUTSIDER0_qrstuvwxyzabcdef';
const KEYS = [OWN_KEY, OUTSIDER_KEY];

test('two owners, two keys: each pull request uses its owner\'s key, and neither key reaches the app', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', '"your own key" runs in Chromium here (WebKit partitions the vault frame; Firefox is untested)');
  // Everything the app's own pages send or receive as a message, recorded from inside the page (the vault's frame is on
  // another origin and is skipped). A binding, so a reload does not lose what came before.
  const messages: string[] = [];
  await context.exposeFunction('__rmdRecordMessage', (text: string) => { messages.push(text); });
  await context.addInitScript((appOrigin) => {
    if (location.origin !== appOrigin) return;
    const record = (window as unknown as { __rmdRecordMessage(text: string): void }).__rmdRecordMessage;
    const text = (data: unknown) => { try { return JSON.stringify(data) ?? String(data); } catch { return String(data); } };
    window.addEventListener('message', (e) => record(text(e.data)), true);
    for (const Kind of [MessagePort, BroadcastChannel]) {
      const proto = Kind.prototype as unknown as { postMessage(data: unknown, ...rest: unknown[]): void };
      const send = proto.postMessage;
      proto.postMessage = function (this: unknown, data: unknown, ...rest: unknown[]) { record(text(data)); return send.call(this, data, ...rest); };
      const onmessage = Object.getOwnPropertyDescriptor(Kind.prototype, 'onmessage')!;
      Object.defineProperty(Kind.prototype, 'onmessage', {
        ...onmessage,
        set(this: unknown, fn: ((e: MessageEvent) => unknown) | null) {
          onmessage.set!.call(this, fn && function (this: unknown, e: MessageEvent) { record(text(e.data)); return fn.call(this, e); });
        },
      });
    }
  }, E2E_APP_ORIGIN);
  // Each request as sent: where to, and its address, headers and body (read when sent; the Keys window closes itself).
  const requests: Promise<{ origin: string; method: string; sent: string }>[] = [];
  context.on('request', (r: Request) => {
    requests.push((async () => {
      const headers = await r.allHeaders().catch(() => r.headers());
      return { origin: new URL(r.url()).origin, method: r.method(), sent: `${r.url()}\n${JSON.stringify(headers)}\n${r.postData() ?? ''}` };
    })());
  });

  const { app, mock } = await signInWithOwnKey(context, { moreKeys: { outsider: OUTSIDER_KEY } });
  const title = app.getByRole('heading', { level: 1 });
  const open = (hash: string) => app.evaluate((h) => { location.hash = h; }, hash);

  // acme: the key saved at sign-in.
  await open('#/acme/docs/pull/1');
  await expect(title).toContainText('Rewrite the contributor guide');

  // outsider: no key yet, so the page offers one; save it in the Keys window the button opens.
  await open('#/outsider/public-docs/pull/1');
  const popupPromise = context.waitForEvent('page');
  await app.getByRole('button', { name: 'Add your own key for outsider' }).click();
  const keys = await popupPromise;
  await expect(keys.locator('[data-form="add-key"]')).toBeVisible();
  await keys.locator('input[name="owner"]').fill('outsider');
  await keys.locator('input[name="key"]').fill(OUTSIDER_KEY);
  // The window was opened for outsider's pull request, so it checks the key against it, saves it and closes itself.
  const closed = keys.waitForEvent('close');
  await keys.locator('[data-form="add-key"] [data-act="add-key"]').click();
  await closed;
  await open('#/');
  await open('#/outsider/public-docs/pull/1');
  await expect(title).toContainText('A public change');

  // Back to acme: still the acme key.
  await open('#/acme/docs/pull/1');
  await expect(title).toContainText('Rewrite the contributor guide');
  await expect(app.locator('li', { hasText: 'docs/spec.md' })).toBeVisible();

  // GitHub (the mock) refused nothing: no request carried a key for the wrong owner.
  expect(mock.requests.filter((r) => r.status === 401)).toEqual([]);
  expect(mock.requests.some((r) => r.pr?.owner === 'outsider')).toBe(true);

  // The recorder saw the vault's answers (the outsider PR's title came over the port), and no key in any of them.
  expect(messages.some((m) => m.includes('A public change'))).toBe(true);
  for (const key of KEYS) expect(messages.filter((m) => m.includes(key))).toEqual([]);

  // No request to anywhere but GitHub carried a key: not in its address, headers or body.
  const sent = await Promise.all(requests);
  expect(sent.filter((r) => r.origin === 'https://api.github.com').some((r) => r.sent.includes(OUTSIDER_KEY))).toBe(true);
  const elsewhere = sent.filter((r) => r.origin !== 'https://api.github.com');
  expect(elsewhere.some((r) => r.origin === E2E_APP_ORIGIN)).toBe(true);
  for (const r of elsewhere) {
    for (const key of KEYS) expect(r.sent.includes(key), `${r.method} to ${r.origin} carried a key`).toBe(false);
  }

  // The app's storage holds no key: local and session storage, IndexedDB and cookies.
  const state = await context.storageState({ indexedDB: true });
  const appState = JSON.stringify({ origins: state.origins.filter((o) => o.origin === E2E_APP_ORIGIN), cookies: state.cookies });
  const session = await app.evaluate(() => JSON.stringify(Object.entries(sessionStorage)));
  for (const key of KEYS) {
    expect(appState.includes(key)).toBe(false);
    expect(session.includes(key)).toBe(false);
  }
});
