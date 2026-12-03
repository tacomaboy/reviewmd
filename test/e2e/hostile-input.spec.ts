/// <reference lib="dom" />
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { expectNoReports, serveBuilt, serveFileText, signIn, watch, type Seen, type Served } from './built-app';
import { E2E_APP_ORIGIN } from './origins';

// R96 regression proof: hostile documents from the security sweep, opened through the real built app under its CSP. The
// page's longest main-thread task (PerformanceObserver 'longtask') must stay under 1,500 ms, and the page must show the
// document or its notice. Inputs are generated here; no megabyte fixtures are committed. One signed-in page is shared by
// the tests in this file (sign-ins are rate limited per address); each test swaps the file text the gateway hands back.
const LIMIT_MS = 1500;
const FILE = '/#/acme/docs/pull/1?file=docs%2Fspec.md';
const LIST = '/#/acme/docs/pull/1';

const iniFence = () => '```ini\n' + 'a'.repeat(99_990) + '\n```\n';
const INPUTS = {
  'one 99,990-character ini token': () => iniFence(),
  'ten 99,990-character ini fences': () => Array.from({ length: 10 }, iniFence).join('\n'),
  'a <div> with 200,000 distinct attributes': () => {
    const names: string[] = [];
    for (let i = 36; i < 200_036; i++) names.push(i.toString(36));
    return '# Design\n\n<div ' + names.join(' ') + '>\nhello\n</div>\n';
  },
  'a 150,000-character []( paragraph': () => '[]('.repeat(50_000) + '\n',
  '16,000 "# a" headings': () => '# a\n'.repeat(16_000),
} as const;
type Name = keyof typeof INPUTS;

let context: BrowserContext;
let page: Page;
let served: Served;
let seen: Seen;
let current = '';
const results: Array<{ input: string; phase: string; longestMs: number; shown: string }> = [];

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext({ baseURL: E2E_APP_ORIGIN });
  page = await context.newPage();
  served = await serveBuilt(context);
  await serveFileText(context, () => current);
  seen = watch(page);
  // Records every long task in the page from the very start (buffered); each phase resets the high-water mark.
  await page.addInitScript(() => {
    const w = window as unknown as { __longest: number };
    w.__longest = 0;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (e.duration > w.__longest) w.__longest = e.duration;
    }).observe({ type: 'longtask', buffered: true });
  });
  await signIn(page);
});

test.afterAll(async () => {
  console.log(`LONGTASKS ${JSON.stringify(results)}`); // the numbers for the report
  await context.close();
});

test.beforeEach(() => {
  served.reports.length = 0;
  seen.enforced.length = 0;
  seen.reportOnly.length = 0;
  seen.console.length = 0;
});

const resetLongest = () => page.evaluate(() => { (window as unknown as { __longest: number }).__longest = 0; });
const shown = async () => ((await page.locator('[data-role="doc-notice"]').count()) > 0 ? 'notice' : 'document');
async function record(input: string, phase: string): Promise<number> {
  await page.waitForTimeout(1000); // long-task entries are delivered after the task ends
  const ms = await page.evaluate(() => Math.round((window as unknown as { __longest: number }).__longest));
  results.push({ input, phase, longestMs: ms, shown: await shown() });
  return ms;
}

/** Opens the file with `name`'s text: from the PR's file list (so the document view mounts afresh), measuring from there. */
async function open(name: Name): Promise<void> {
  current = INPUTS[name]();
  expect(Buffer.byteLength(current, 'utf8')).toBeLessThanOrEqual(1_048_576);
  await page.goto(LIST);
  await expect(page.getByRole('link', { name: /docs\/spec\.md/ })).toBeVisible();
  await resetLongest();
  await page.goto(FILE);
  await expect(page.locator('[data-role="doc-body"] .ProseMirror, [data-role="doc-notice"]').first()).toBeVisible({ timeout: 30_000 });
  expect(await record(name, 'open')).toBeLessThan(LIMIT_MS);
}

async function toggleTheme(name: Name): Promise<void> {
  for (const t of ['dark', 'light', 'dark']) {
    await resetLongest();
    await page.locator('label.theme select').selectOption(t);
    await expect(page.locator('html')).toHaveAttribute('data-theme', t);
    expect(await record(name, `theme → ${t}`)).toBeLessThan(LIMIT_MS);
  }
}

async function nothingBlocked(): Promise<void> {
  expect(seen.enforced).toEqual([]);
  expect(seen.reportOnly).toEqual([]);
  await expectNoReports(page, served);
}

test('(1) a 99,990-character single-token ini fence renders as plain code, no long task; then the theme toggles cheaply (5)', async () => {
  await open('one 99,990-character ini token');
  const code = page.locator('[data-role="doc-body"] pre code');
  await expect(code).toHaveCount(1);
  expect(await code.locator('[class^="hljs-"]').count()).toBe(0);
  await toggleTheme('one 99,990-character ini token');
  await nothingBlocked();
});

test('(1) ten such fences (about 1 MB)', async () => {
  await open('ten 99,990-character ini fences');
  await expect(page.locator('[data-role="doc-body"] pre code')).toHaveCount(10);
  await nothingBlocked();
});

test('(2) a <div> with 200,000 distinct attributes shows its source, not a preview', async () => {
  await open('a <div> with 200,000 distinct attributes');
  const chip = page.locator('[data-node="html_block"]');
  await expect(chip).toContainText('Too complex to preview');
  await expect(chip.locator('[data-role="html-preview"]')).toHaveCount(0);
  await nothingBlocked();
});

test('(3) a 150,000-character []( paragraph renders, and Source opens as plain text without a long task', async () => {
  await open('a 150,000-character []( paragraph');
  await resetLongest();
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  const host = page.locator('[data-role="source-view"]');
  await expect(host).toHaveAttribute('data-syntax', 'plain');
  await expect.poll(() => host.evaluate((h) => !!h.shadowRoot?.querySelector('.cm-editor'))).toBe(true);
  expect(await record('a 150,000-character []( paragraph', 'Source')).toBeLessThan(LIMIT_MS);
  await nothingBlocked();
});

test('(4) 16,000 "# a" headings render without a long task, with user-content- ids; then the theme toggles cheaply (5)', async () => {
  await open('16,000 "# a" headings');
  expect(await shown()).toBe('document');
  await expect(page.locator('[data-role="doc-body"] h1').first()).toHaveAttribute('id', 'user-content-a');
  await expect(page.locator('[data-role="doc-body"] h1').nth(1)).toHaveAttribute('id', 'user-content-a-1');
  await toggleTheme('16,000 "# a" headings');
  await nothingBlocked();
});
