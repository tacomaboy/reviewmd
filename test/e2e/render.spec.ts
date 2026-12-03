/// <reference lib="dom" />
import { expect, test } from '@playwright/test';
import { HEAD_OID } from '../mock-github/fixtures.ts';
import { expectNoReports, serveBuilt, signIn, watch } from './built-app';

// The built app under its real CSP (see built-app.ts; global-setup.ts builds it).
test.describe.configure({ mode: 'serial' });

test('spec.md renders under the real policy: headings, table, callout, chips, highlighted code, safe links; nothing blocked', async ({ page }) => {
  const served = await serveBuilt(page.context());
  const seen = watch(page);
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
  // Mermaid is not wired yet: the diagram shows its source with a plain note
  await expect(doc.locator('[data-role="mermaid-fallback"]')).toContainText("couldn't be drawn");
  await expect(doc.locator('[data-role="mermaid-fallback"] code')).toContainText('graph TD');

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
  const seen = watch(page);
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
      // from ReviewMD's theme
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
