/// <reference lib="dom" />
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { HEAD_OID } from '../mock-github/fixtures.ts';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './origins';

// The dev server ignores _headers, and its unbundled scripts and injected styles could never satisfy the real policy
// (script-src is the /assets/ folder). So this spec builds the app with the e2e origins and serves the built files from the
// app's own address with the headers the build wrote (the real CSP from public/_headers.template). Only /api/* goes on to
// the dev server's Worker, which talks to the mock GitHub.
const CLIENT = join(process.cwd(), 'dist', 'client');
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.map': 'application/json' };

function builtHeaders(): Record<string, string> {
  const lines = readFileSync(join(CLIENT, '_headers'), 'utf8').split('\n');
  const out: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    if (line.trim() === '') break; // the first rule, "/*", ends at the blank line
    const m = /^\s+([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (m) out[m[1]!.toLowerCase()] = m[2]!.trim();
  }
  return out;
}

async function serveBuilt(context: BrowserContext): Promise<void> {
  const headers = builtHeaders();
  await context.route((u) => u.origin === E2E_APP_ORIGIN && !u.pathname.startsWith('/api/'), async (route) => {
    const { pathname } = new URL(route.request().url());
    let file = join(CLIENT, pathname === '/' ? 'index.html' : pathname);
    if (!file.startsWith(CLIENT) || !existsSync(file)) file = join(CLIENT, 'index.html'); // single-page fallback
    await route.fulfill({ status: 200, body: readFileSync(file), headers: { ...headers, 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' } });
  });
}

test.describe.configure({ mode: 'serial' });
test.beforeAll(() => {
  const env = { ...process.env, REVIEWMD_APP_ORIGIN: E2E_APP_ORIGIN, REVIEWMD_VAULT_ORIGIN: E2E_VAULT_ORIGIN };
  execFileSync(process.execPath, ['scripts/write-headers.mjs'], { env, stdio: 'inherit' });
  execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], { env, stdio: 'inherit' });
});

type Seen = { enforced: string[]; reportOnly: string[]; console: string[] };
function watch(page: Page): Seen {
  const seen: Seen = { enforced: [], reportOnly: [], console: [] };
  page.on('pageerror', (e) => seen.console.push(`page error: ${e.message}`));
  page.on('console', (m) => { if (/Content Security Policy|Refused to|violates the following/i.test(m.text()) && !/connect-src|WebSocket|ws:/i.test(m.text())) seen.console.push(m.text()); });
  void page.exposeFunction('__csp', (disposition: string, text: string) => { (disposition === 'enforce' ? seen.enforced : seen.reportOnly).push(text); });
  void page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      (window as unknown as { __csp(d: string, t: string): void }).__csp(e.disposition, `${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`);
    });
  });
  return seen;
}

async function signIn(page: Page): Promise<void> {
  await page.context().route(/github(usercontent)?\.com/, (route) => route.abort());
  await page.goto('/');
  await page.getByRole('link', { name: 'Sign in with GitHub' }).click();
  await expect(page).toHaveURL(E2E_APP_ORIGIN + '/');
  // The redirect after sign-in is answered by the dev server, past the route above; reload so the built app (and its policy) is what runs.
  const res = await page.reload();
  const csp = res?.headers()['content-security-policy'] ?? '';
  expect(csp).toContain(`script-src ${E2E_APP_ORIGIN}/assets/`);
  expect(csp).toContain("style-src 'self'");
  expect(csp).toContain("default-src 'none'");
  await expect(page.locator('[data-role="who"]')).toContainText('Signed in as octo-e2e');
}

test('spec.md renders under the real policy: headings, table, callout, chips, highlighted code, safe links; nothing blocked', async ({ page }) => {
  await serveBuilt(page.context());
  const seen = watch(page);
  await signIn(page);
  await page.goto('/#/acme/docs/pull/1?file=docs%2Fspec.md');
  const doc = page.locator('[data-role="doc-body"]');
  await expect(doc.locator('h1')).toHaveText('Review spec');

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

  // a fragment link scrolls in the document and leaves the address alone
  const before = page.url();
  await doc.locator('a', { hasText: 'jump' }).click();
  expect(page.url()).toBe(before);

  // no script, no handler attribute, nothing editable, anywhere in the page
  expect(await page.locator('script:not([src])').count()).toBe(0);
  expect(await doc.locator('script').count()).toBe(0);
  expect(await doc.locator('[onclick],[onerror],[onload],[onmouseover]').count()).toBe(0);
  await expect(doc.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');

  expect(seen.enforced).toEqual([]);
  expect(seen.console).toEqual([]);
  // The trusted-types policy is report-only for now, and the document view already satisfies it.
  expect(seen.reportOnly).toEqual([]);
});

test('Source view: CodeMirror styles apply under style-src self (adopted stylesheet), with line numbers and the earmark gutter', async ({ page }) => {
  await serveBuilt(page.context());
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
});
