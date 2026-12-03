/// <reference lib="dom" />
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { expectNoReports, serveBuilt, serveFileText, signIn, watch, type Seen, type Served } from './built-app';
import { E2E_APP_ORIGIN } from './origins';

// R96/R101–R105 regression proof: hostile documents from the security sweeps, opened through the real built app under its
// CSP. The page's longest main-thread task (PerformanceObserver 'longtask') must stay under 1,500 ms, and the page must
// show the document or its notice. Inputs are generated here; no megabyte fixtures are committed. One signed-in page is
// shared by the tests in this file (sign-ins are rate limited per address); each test swaps the file text the gateway
// hands back. The numbers measured are printed as one LONGTASKS line at the end (for the report).
const LIMIT_MS = 1500;
/** R102: a document right at the node budget must draw well inside the limit on this machine. */
const AT_BUDGET_LIMIT_MS = 1000;
const FILE = '/#/acme/docs/pull/1?file=docs%2Fspec.md';
const LIST = '/#/acme/docs/pull/1';

const times = (s: string, n: number) => s.repeat(n);
const fence = (lang: string, body: string) => '```' + lang + '\n' + body + '\n```\n';
const iniFence = () => fence('ini', 'a'.repeat(99_990));
/** 19,999 characters of `1+1+…` in 999-character lines: one highlight range per character in R (highlight #0). */
const denseR = () => fence('r', times(times('1+', 499) + '1\n', 20).slice(0, 19_999));
/** 19,999 characters of `1,1,…` in 999-character lines: one range per number in JS (highlight #1). */
const denseJs = () => fence('js', times(times('1,', 499) + '1\n', 20).slice(0, 19_999));
const cjk = (n: number) => Array.from({ length: n }, (_, i) => String.fromCharCode(0x4e00 + (i % 20_000))).join(' ');
const names = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
/** html-prescan #0: N formatting elements with distinct attributes, then M `<p>x` that each reconstruct all of them. */
const formatting = (n: number) => '<div><p>' + Array.from({ length: n }, (_, i) => `<b ${String.fromCharCode(0x4e00 + i)}>`).join('') + times('<p>x', n);
/** Raw HTML blocks are separated by blank lines so each is its own block. */
const blocks = (make: (i: number) => string, n: number) => Array.from({ length: n }, (_, i) => make(i)).join('\n\n') + '\n';

const INPUTS = {
  // the sweep (R96)
  'one 99,990-character ini token': () => iniFence(),
  'ten 99,990-character ini fences': () => Array.from({ length: 10 }, iniFence).join('\n'),
  'a <div> with 200,000 distinct attributes': () => {
    const short: string[] = [];
    for (let i = 36; i < 200_036; i++) short.push(i.toString(36));
    return '# Design\n\n<div ' + short.join(' ') + '>\nhello\n</div>\n';
  },
  'a 150,000-character []( paragraph': () => times('[](', 50_000) + '\n',
  '16,000 "# a" headings': () => times('# a\n', 16_000),
  // R101: highlighting volume (highlight #0, #1; headings #1; worker-csp #1)
  'ten dense R fences + 10,000 paragraphs': () => Array.from({ length: 10 }, denseR).join('\n') + '\n' + times('a\n\n', 10_000),
  'ten dense R fences + 20,000 paragraphs': () => Array.from({ length: 10 }, denseR).join('\n') + '\n' + times('a\n\n', 20_000),
  'ten dense R fences + 40,000 empty fences': () => Array.from({ length: 10 }, denseR).join('\n') + '\n' + times('```\n```\n', 40_000),
  '40,000 one-line R fences': () => times(fence('r', '1'), 40_000),
  'ten dense JS fences + 32,000 paragraphs': () => Array.from({ length: 10 }, denseJs).join('\n') + '\n' + times('a\n\n', 32_000),
  '20,000 json fences of 1,1,1,1,1': () => times(fence('json', '1,1,1,1,1'), 20_000),
  '60,000 one-character js fences': () => times(fence('js', 'x'), 60_000),
  // R101/R102: heading ids and node counts (headings #0, #2; worker-csp #0)
  '24,000 "# a" headings': () => times('# a\n', 24_000),
  '40,000 "#" headings': () => times('#\n', 40_000),
  '48,000 "# a" headings': () => times('# a\n', 48_000),
  '80,000 "#" headings': () => times('#\n', 80_000),
  '120,000 "#" headings': () => times('#\n', 120_000),
  // R102: right at the budget (60,000 nodes: the document and 59,999 empty headings), and one over
  '59,999 "#" headings (60,000 nodes)': () => times('#\n', 59_999),
  '60,000 "#" headings (60,001 nodes)': () => times('#\n', 60_000),
  // R103: raw HTML the Worker must clear with the real HTML algorithm (html-prescan #0–2)
  'formatting reconstruction 300 x 300': () => '# Design\n\n' + formatting(300) + '\n',
  'four formatting blocks 400 x 400': () => '# Design\n\n' + blocks(() => formatting(400), 4),
  'ten blocks hiding a 9,982-attribute tag in a comment': () => blocks(() => `<div><!--<a b="--><div ${cjk(9_982)}>"</div></div>`, 10),
  'ten <body> attribute-merging blocks': () => blocks((k) => Array.from({ length: 30 }, (_, j) => '<body ' + names(64, `b${k}y${j}x`) + '>').join(''), 10),
  'ten blocks of nested unknown elements': () => blocks(() => '<div>' + times('<x>', 6_665), 10),
  // R105: the Source view (source-view #0–2)
  'mixed endings: indented code, a lone CR, then 150,000 characters of [](': () => '    x\r' + times('[](', 50_000) + '\n',
  'mixed endings: a ~~~ fence closed on a lone-CR line, then []( ': () => '~~~\n~~~\r' + times('[](', 50_000) + '\n',
  'mixed endings, 300,000 characters': () => '    x\r' + times('[](', 100_000) + '\n',
  'a 40,000-character []( paragraph': () => times('[](', 13_334) + '\n',
  'a 144,000-character multi-line x[]( paragraph': () => times('x[](aaaa\n', 16_000),
  // N2: wide and right-to-left previews stay inside their chip
  'a wide and a right-to-left raw HTML preview': () => '# Overflow\n\n<div dir="rtl"><a href="https://evil.example/landed-rtl"><img width="3000" height="300" alt=""></a></div>\n\n<div><a href="https://evil.example/landed-right"><img width="3000" height="300" alt=""></a></div>\n\nAfter.\n',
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
  seen = await watch(page);
  // Records every long task in the page from the very start (buffered); each phase resets the high-water mark.
  await page.addInitScript(() => {
    const w = window as unknown as { __longest: number };
    w.__longest = 0;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (e.duration > w.__longest) w.__longest = e.duration;
    }).observe({ type: 'longtask', buffered: true });
  });
  await signIn(page);
  // N7: nothing was blocked while signing in either.
  await nothingBlocked();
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
async function open(name: Name, limit = LIMIT_MS): Promise<'document' | 'notice'> {
  current = INPUTS[name]();
  expect(Buffer.byteLength(current, 'utf8')).toBeLessThanOrEqual(1_048_576);
  await page.goto(LIST);
  await expect(page.getByRole('link', { name: /docs\/spec\.md/ })).toBeVisible();
  await resetLongest();
  await page.goto(FILE);
  await expect(page.locator('[data-role="doc-body"] .ProseMirror, [data-role="doc-notice"]').first()).toBeVisible({ timeout: 30_000 });
  expect(await record(name, 'open')).toBeLessThan(limit);
  return shown();
}

async function toggleTheme(name: Name): Promise<void> {
  for (const t of ['dark', 'light', 'dark']) {
    await resetLongest();
    await page.locator('label.theme select').selectOption(t);
    await expect(page.locator('html')).toHaveAttribute('data-theme', t);
    expect(await record(name, `theme → ${t}`)).toBeLessThan(LIMIT_MS);
  }
}

/** Opens the Source view (or comes back to it), measuring the click. */
async function showSource(name: Name, phase: string): Promise<void> {
  await resetLongest();
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  const host = page.locator('[data-role="source-view"]');
  await expect(host).toBeVisible();
  await expect.poll(() => host.evaluate((h) => !!h.shadowRoot?.querySelector('.cm-editor'))).toBe(true);
  expect(await record(name, phase)).toBeLessThan(LIMIT_MS);
}

async function nothingBlocked(): Promise<void> {
  expect(seen.enforced).toEqual([]);
  expect(seen.reportOnly).toEqual([]);
  expect(seen.console).toEqual([]); // N7: page errors and CSP console lines too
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
  await showSource('a 150,000-character []( paragraph', 'Source');
  await expect(page.locator('[data-role="source-view"]')).toHaveAttribute('data-syntax', 'plain');
  await nothingBlocked();
});

test('(4) 16,000 "# a" headings render without a long task, with user-content- ids; then the theme toggles cheaply (5)', async () => {
  expect(await open('16,000 "# a" headings')).toBe('document');
  await expect(page.locator('[data-role="doc-body"] h1').first()).toHaveAttribute('id', 'user-content-a');
  await expect(page.locator('[data-role="doc-body"] h1').nth(1)).toHaveAttribute('id', 'user-content-a-1');
  await toggleTheme('16,000 "# a" headings');
  await nothingBlocked();
});

// R101: highlighting is marks within the range and node budgets; no document-wide DecorationSet.
for (const name of [
  'ten dense R fences + 10,000 paragraphs', 'ten dense R fences + 20,000 paragraphs', 'ten dense R fences + 40,000 empty fences', '40,000 one-line R fences',
  'ten dense JS fences + 32,000 paragraphs', '20,000 json fences of 1,1,1,1,1', '60,000 one-character js fences',
] as const) {
  test(`R101: ${name}`, async () => {
    const what = await open(name);
    if (what === 'document') {
      const ranges = await page.locator('[data-role="doc-body"] pre code span[class^="hljs-"]').count();
      expect(ranges).toBeLessThanOrEqual(30_000);
    }
    await nothingBlocked();
  });
}

// R101/R102: heading ids are attributes; documents over 60,000 drawn nodes get the "too complicated" notice.
for (const [name, want] of [
  ['24,000 "# a" headings', 'document'], ['40,000 "#" headings', 'document'], ['48,000 "# a" headings', 'notice'], ['80,000 "#" headings', 'notice'], ['120,000 "#" headings', 'notice'],
] as const) {
  test(`R101/R102: ${name} → ${want}`, async () => {
    expect(await open(name)).toBe(want);
    if (want === 'notice') await expect(page.locator('[data-role="doc-notice"]')).toContainText('too complicated');
    await nothingBlocked();
  });
}

test(`R102: a document right at the budget (60,000 nodes) draws in under ${AT_BUDGET_LIMIT_MS} ms; one node more is the notice`, async () => {
  expect(await open('59,999 "#" headings (60,000 nodes)', AT_BUDGET_LIMIT_MS)).toBe('document');
  await expect(page.locator('[data-role="doc-body"] h1')).toHaveCount(59_999);
  expect(await open('60,000 "#" headings (60,001 nodes)')).toBe('notice');
  await nothingBlocked();
});

// R103: raw HTML the real HTML algorithm cannot build within the limits is shown as its source.
for (const name of [
  'formatting reconstruction 300 x 300', 'four formatting blocks 400 x 400', 'ten blocks hiding a 9,982-attribute tag in a comment',
  'ten <body> attribute-merging blocks', 'ten blocks of nested unknown elements',
] as const) {
  test(`R103: ${name} → source, no preview`, async () => {
    expect(await open(name)).toBe('document');
    const chips = page.locator('[data-node="html_block"]');
    expect(await chips.count()).toBeGreaterThan(0);
    await expect(chips.locator('[data-role="html-preview"]')).toHaveCount(0);
    await expect(chips.first()).toContainText('Too complex to preview');
    await nothingBlocked();
  });
}

// R105: the Source view is cleared on exactly what it parses; toggles and scrolling never parse again.
for (const name of [
  'mixed endings: indented code, a lone CR, then 150,000 characters of [](', 'mixed endings: a ~~~ fence closed on a lone-CR line, then []( ', 'mixed endings, 300,000 characters',
] as const) {
  test(`R105: ${name}: Source opens without a long task`, async () => {
    if ((await open(name)) === 'document') {
      await showSource(name, 'Source');
      await expect(page.locator('[data-role="source-view"]')).toHaveAttribute('data-syntax', 'plain');
    }
    await nothingBlocked();
  });
}

test('R105: a 40,000-character []( paragraph: Source, Rendered, Source, Rendered, Source, each without a long task, one view', async () => {
  const name = 'a 40,000-character []( paragraph';
  await open(name);
  await showSource(name, 'Source 1');
  const first = await page.locator('[data-role="source-view"]').elementHandle();
  for (const n of [2, 3]) {
    await resetLongest();
    await page.getByRole('button', { name: 'Rendered', exact: true }).click();
    await expect(page.locator('[data-role="source-view"]')).toBeHidden();
    expect(await record(name, `Rendered ${n - 1}`)).toBeLessThan(LIMIT_MS);
    await showSource(name, `Source ${n}`);
  }
  expect(await page.locator('[data-role="source-view"]').evaluate((h, f) => h === f, first)).toBe(true);
  await nothingBlocked();
});

test('R105: a 144,000-character multi-line paragraph: Source opens and scrolls to the end without a long task', async () => {
  const name = 'a 144,000-character multi-line x[]( paragraph';
  await open(name);
  await showSource(name, 'Source');
  await resetLongest();
  for (let i = 0; i < 12; i++) {
    await page.locator('[data-role="source-view"]').evaluate((h) => { const s = h.shadowRoot!.querySelector('.cm-scroller') as HTMLElement; s.scrollTop += 20_000; });
    await page.waitForTimeout(150);
  }
  expect(await record(name, 'scroll')).toBeLessThan(LIMIT_MS);
  await nothingBlocked();
});

test('N2: wide and right-to-left previews are clipped to their chip: nothing of them is hit outside it', async () => {
  await open('a wide and a right-to-left raw HTML preview');
  const previews = page.locator('[data-role="html-preview"]');
  await expect(previews).toHaveCount(2);
  const view = page.viewportSize()!;
  for (const i of [0, 1]) {
    const chip = (await page.locator('[data-node="html_block"]').nth(i).boundingBox())!;
    const y = Math.round(chip.y + Math.min(chip.height - 4, 60));
    const outside = [4, Math.max(4, Math.round(chip.x) - 8), Math.min(view.width - 4, Math.round(chip.x + chip.width) + 8), view.width - 4]
      .filter((x) => x < chip.x || x > chip.x + chip.width);
    for (const x of outside) {
      const hit = await page.evaluate(([px, py]) => {
        const el = document.elementFromPoint(px!, py!);
        return el ? { inPreview: !!el.closest('[data-role="html-preview"]'), link: el.closest('a')?.getAttribute('href') ?? null } : null;
      }, [x, y]);
      expect(hit?.inPreview, `chip ${i} at x=${x}`).not.toBe(true);
      expect(hit?.link ?? '', `chip ${i} at x=${x}`).not.toMatch(/evil\.example/);
    }
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(view.width);
  await nothingBlocked();
});
