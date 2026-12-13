/// <reference lib="dom" />
import { expect, test } from '@playwright/test';
import { HEAD_OID } from '../mock-github/fixtures.ts';
import { expectNoReports, reportingHeaders, serveBuilt, signIn, watch } from './built-app';
import { E2E_APP_ORIGIN } from './origins';

// The built app under its real CSP (see built-app.ts; global-setup.ts builds it).
test.describe.configure({ mode: 'serial' });

test('spec.md renders under the real policy: headings, table, callout, chips, highlighted code, safe links; nothing blocked', async ({ page }) => {
  const served = await serveBuilt(page.context());
  const seen = await watch(page);
  await signIn(page);
  // R93: the PR's file list does not load the document view; opening a file loads its chunk from /assets/.
  await page.goto('/#/acme/docs/pull/1');
  await expect(page.getByRole('link', { name: /docs\/spec\.md/ })).toBeVisible();
  expect(served.requests.filter((r) => /DocumentView-/.test(r))).toEqual([]);
  await page.goto('/#/acme/docs/pull/1?file=docs%2Fspec.md');
  const doc = page.locator('[data-role="doc-body"]');
  await expect(doc.locator('h1')).toHaveText('Review spec');
  expect(served.requests.filter((r) => /^\/assets\/DocumentView-[\w-]+\.js$/.test(r))).toHaveLength(1);
  expect(served.requests.some((r) => /^\/assets\/parse-worker-[\w-]+\.js$/.test(r))).toBe(true);

  await expect(doc.locator('table th').first()).toHaveText('Name');
  await expect(doc.locator('table td', { hasText: 'Ada' })).toHaveCount(1);
  await expect(doc.locator('[data-node="alert"][data-kind="note"]')).toContainText('Comments stay on GitHub.');
  await expect(doc.locator('[data-node="front_matter"]')).toContainText('title: Review spec');
  const html = doc.locator('[data-node="html_block"]');
  await expect(html.locator('[data-role="html-preview"] b')).toHaveText('HTML');
  await expect(html.locator('[data-role="html-preview"] [onclick], [data-role="html-preview"] [class]')).toHaveCount(0);
  await expect(doc.locator('pre code .hljs-keyword').first()).toHaveText('const');
  await doc.locator('[data-node="mermaid"]').scrollIntoViewIfNeeded();
  const diagram = doc.frameLocator('[data-role="mermaid-host"] iframe');
  await expect(diagram.locator('svg')).toContainText('Open PR', { timeout: 10_000 });

  // links
  const ext = doc.locator('a', { hasText: 'an outside page' });
  await expect(ext).toHaveAttribute('href', 'https://example.com/page');
  await expect(ext).toHaveAttribute('target', '_blank');
  await expect(ext).toHaveAttribute('rel', 'noopener noreferrer nofollow');
  await expect(doc.locator('a', { hasText: 'the guide' })).toHaveAttribute('href', `https://github.com/acme/docs/blob/${HEAD_OID}/docs/guide.md`);
  await expect(doc.locator('a', { hasText: 'a bad link' })).toHaveCount(0);
  await expect(doc.getByText('a bad link')).toBeVisible();
  // images load nothing yet
  await expect(doc.locator('[data-node="image"]')).toContainText('A picture');
  await expect(doc.locator('img:not(.ProseMirror-separator)')).toHaveCount(0);

  // a fragment link has no address; it scrolls in the document and leaves the address alone
  const jump = doc.locator('[data-fragment]', { hasText: 'jump' });
  await expect(jump).not.toHaveAttribute('href', /.*/);
  const before = page.url();
  await jump.click();
  expect(page.url()).toBe(before);
  // headings carry user-content- ids only
  for (const id of await doc.locator('h1,h2,h3,h4,h5,h6').evaluateAll((hs) => hs.map((h) => h.id))) expect(id).toMatch(/^user-content-/);

  // no script, no handler attribute, nothing editable, anywhere in the page
  expect(await page.locator('script:not([src])').count()).toBe(0);
  expect(await doc.locator('script').count()).toBe(0);
  expect(await doc.locator('[onclick],[onerror],[onload],[onmouseover]').count()).toBe(0);
  await expect(doc.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');

  expect(seen.enforced).toEqual([]);
  expect(seen.console).toEqual([]);
  // The trusted-types policy is report-only for now, and the document view (and its Worker) already satisfies it.
  expect(seen.reportOnly).toEqual([]);
  await expectNoReports(page, served);
});

test('Source view: CodeMirror styles apply under style-src self (adopted stylesheet), with line numbers and the earmark gutter', async ({ page }) => {
  const served = await serveBuilt(page.context());
  const seen = await watch(page);
  await signIn(page);
  await page.goto('/#/acme/docs/pull/1?file=docs%2Fspec.md');
  await expect(page.locator('[data-role="doc-body"] h1')).toBeVisible();
  await page.getByRole('button', { name: 'Source', exact: true }).click();

  const probe = await page.evaluate(() => {
    const shadow = document.querySelector('[data-role="source-view"]')!.shadowRoot!;
    const editor = shadow.querySelector('.cm-editor') as HTMLElement | null;
    const scroller = shadow.querySelector('.cm-scroller') as HTMLElement | null;
    const content = shadow.querySelector('.cm-content') as HTMLElement | null;
    return {
      hasEditor: !!editor,
      styleTags: shadow.querySelectorAll('style').length + document.querySelectorAll('style').length,
      adopted: shadow.adoptedStyleSheets.length,
      // from CodeMirror's own base theme: the scroller is a flex box that scrolls
      scrollerDisplay: scroller ? getComputedStyle(scroller).display : null,
      scrollerOverflow: scroller ? getComputedStyle(scroller).overflowX : null,
      // from Review-MD's theme
      contentFont: content ? getComputedStyle(content).fontFamily : null,
      lineNumbers: shadow.querySelectorAll('.cm-lineNumbers .cm-gutterElement').length,
      earmarkGutter: shadow.querySelectorAll('.cm-earmark-gutter').length,
      readOnly: content?.getAttribute('contenteditable'),
    };
  });
  expect(probe.hasEditor).toBe(true);
  expect(probe.adopted).toBeGreaterThan(0);
  expect(probe.styleTags).toBe(0);
  expect(probe.scrollerDisplay).toBe('flex');
  expect(probe.scrollerOverflow).toBe('auto');
  expect(probe.contentFont).toMatch(/monospace|Consolas|Menlo/);
  expect(probe.lineNumbers).toBeGreaterThan(10);
  expect(probe.earmarkGutter).toBeGreaterThan(0);
  expect(probe.readOnly).toBe('false');
  expect(seen.enforced).toEqual([]);
  expect(seen.console).toEqual([]);
  expect(seen.reportOnly).toEqual([]); // review Minor 7
  await expectNoReports(page, served);
});

test('the report collector works: a deliberate violation on the page reaches it (so an empty list means something)', async ({ page }) => {
  const served = await serveBuilt(page.context());
  // No sign-in needed (and none spent: sign-ins are rate limited per address): the start page is the built app too.
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
  await page.evaluate(() => {
    const s = document.createElement('style');
    s.textContent = 'p { color: red }';
    document.head.append(s); // style-src 'self' refuses inline styles: enforced
    try { document.createElement('div').innerHTML = '<b>x</b>'; } catch { /* report-only: not thrown */ } // a Trusted Types sink: report-only
  });
  await expect.poll(() => served.reports.join(' | '), { timeout: 10_000 }).toMatch(/style-src/);
  await expect.poll(() => served.reports.join(' | '), { timeout: 10_000 }).toMatch(/require-trusted-types-for/);
});

test('N7: the report collector works for the Worker too: a violation inside a module Worker under /assets/ reaches it', async ({ page, browserName }) => {
  // WebKit refuses the eval but sends no report from the Worker's own scope (Task 25 R246).
  test.skip(browserName !== 'chromium', 'reports from a Worker scope are Chromium-only');
  const served = await serveBuilt(page.context());
  // A test-only Worker script, served from the app's /assets/ with the same (reporting) headers as the parse Worker. It
  // tries eval, which script-src refuses: the report comes from the Worker's own scope, which no page listener can see.
  const headers = reportingHeaders();
  await page.context().route(`${E2E_APP_ORIGIN}/assets/parse-worker-control.js`, (route) => route.fulfill({
    status: 200,
    headers: { ...headers, 'content-type': 'text/javascript; charset=utf-8' },
    body: 'let r = "blocked"; try { r = String(eval("1 + 1")); } catch { /* refused by the policy */ } postMessage(r);',
  }));
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
  const said = await page.evaluate(() => new Promise<string>((resolve) => {
    const w = new Worker('/assets/parse-worker-control.js', { type: 'module' });
    w.onmessage = (e) => resolve(String(e.data));
    w.onerror = () => resolve('error');
    setTimeout(() => resolve('silent'), 10_000);
  }));
  expect(said).toBe('blocked');
  await expect.poll(() => served.reports.join(' | '), { timeout: 10_000 }).toMatch(/enforce script-src[^|]*eval[^|]*parse-worker-control.js/);
});
