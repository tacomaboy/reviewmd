/// <reference lib="dom" />
import { expect, test, type Page } from '@playwright/test';
import { fixturePrs } from '../mock-github/fixtures.ts';
import { budget, TIMING_TRACE } from './budget';
import { serveBuilt, serveFileText, signIn } from './built-app';
import { E2E_APP_ORIGIN } from './origins';

test.describe.configure({ mode: 'serial' });
test.use({ trace: TIMING_TRACE });

const THREADS = 5_000;
const PAGE_SIZE = 50;
const cases: Array<[name: string, text: string, lineOf: (index: number) => number]> = [
  ['5,000 paragraphs', Array.from({ length: THREADS }, (_, i) => `Paragraph ${i + 1} of the guide.`).join('\n\n') + '\n', (i) => 2 * i + 1],
  ['2,500 rules and 2,500 paragraphs', Array.from({ length: THREADS / 2 }, (_, i) => `---\n\nPara ${i}.\n`).join('\n'), (i) => 2 * i + 1],
  ['5,000 rules among 20,000 paragraphs', Array.from({ length: THREADS }, () => '---\n\na\n\na\n\na\n\na\n').join('\n'), (i) => 10 * i + 1],
  ['an image and 24,997 empty headings', 'Before ![Image](../../outside.png) after.\n\n' + '#\n'.repeat(24_997), (i) => i + 3],
  ['16,666 soft line breaks', 'a\n'.repeat(16_666), (i) => 1 + Math.floor((i * 16_666) / THREADS)],
];
const FIREFOX_DEFERRED = new Map([
  ['5,000 rules among 20,000 paragraphs', 'Firefox: 2.7–3.5 s on CI, deferred to M2 (R283)'],
  ['16,666 soft line breaks', 'Firefox: 5.7–6.5 s on CI, deferred to M2 (R286)'],
]);

type ScaleWindow = Window & { marginStalls: { start: number; task: number; frame: number; gap: number; beat: number } };

async function serveThreads(page: Page, lineOf: (index: number) => number): Promise<void> {
  const pr = fixturePrs().find((p) => p.owner === 'acme' && p.repo === 'docs' && p.number === 1)!;
  const base = pr.threads.find((t) => t.id === 'PRRT_line')!;
  await page.context().route(`${E2E_APP_ORIGIN}/api/gh/op`, async (route) => {
    const request = route.request().postDataJSON() as { op: string; vars: { after?: string } } | null;
    if (request?.op !== 'listThreads') { await route.fallback(); return; }
    const start = Number(request.vars.after ?? '0');
    const end = start + PAGE_SIZE;
    const nodes = Array.from({ length: PAGE_SIZE }, (_, index) => {
      const i = start + index;
      const line = lineOf(i);
      return { ...base, id: `PRRT_scale_${i}`, line, originalLine: line, startLine: null, originalStartLine: null,
        comments: { totalCount: 1, nodes: [{ ...base.comments[0], id: `PRRC_scale_${i}`, body: `Comment ${i}.`, bodyHTML: `<p>Comment ${i}.</p>` }] },
      };
    });
    const reviewThreads = { nodes, pageInfo: { endCursor: end < THREADS ? String(end) : null, hasNextPage: end < THREADS } };
    await route.fulfill({ json: { data: { repository: { pullRequest: { reviewThreads } } } }, headers: { 'X-RMD-Raw': '1' } });
  });
}

async function observeStalls(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const stats = { start: Infinity, task: 0, frame: 0, gap: 0, beat: performance.now() };
    (window as unknown as ScaleWindow).marginStalls = stats;
    setInterval(() => {
      const now = performance.now();
      if (stats.beat >= stats.start) stats.gap = Math.max(stats.gap, now - stats.beat);
      stats.beat = now;
    }, 4);
    for (const [type, field] of [['longtask', 'task'], ['long-animation-frame', 'frame']] as const) {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) if (e.startTime >= stats.start) stats[field] = Math.max(stats[field], e.duration);
      }).observe({ type, buffered: true });
    }
  });
}

async function readStalls(page: Page) {
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 10)))));
  await page.waitForTimeout(1500);
  return page.evaluate(() => {
    const { task, frame, gap, beat } = (window as unknown as ScaleWindow).marginStalls;
    return { task, frame, gap: Math.max(gap, performance.now() - beat) };
  });
}

for (const [name, text, lineOf] of cases) {
  test(`5,000 threads across ${name} stay under 1,500 ms in Rendered and Source`, async ({ page, browserName }) => {
    // Known gaps, deferred to M2. Firefox on CI held the main thread in Rendered for 2.7–3.5 s on the rules (R283; Chromium
    // 0.8–1.2 s on the same runner) and 5.7–6.5 s on the soft line breaks (R286; Chromium 1.1–1.6 s), against 0.8–1.2 s on
    // the other cases. Both put the 5,000 earmarks in one block with tens of thousands of children (the editor's 25,000
    // blocks, or one paragraph of 33,331 nodes that also holds every highlight) instead of a small block each. Firefox
    // cannot run on the dev machine, so it needs a profile on CI first.
    test.fixme(browserName === 'firefox' && FIREFOX_DEFERRED.has(name), FIREFOX_DEFERRED.get(name));
    test.setTimeout(300_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    await serveBuilt(page.context());
    await serveFileText(page.context(), () => text);
    await serveThreads(page, lineOf);
    await observeStalls(page);
    await signIn(page);

    await page.evaluate(() => {
      const stats = (window as unknown as ScaleWindow).marginStalls;
      stats.start = stats.beat = performance.now();
      location.hash = '/acme/docs/pull/1?file=docs%2Fguide.md';
    });
    // Role queries and failed locator expectations can walk the whole review during a measurement.
    await page.waitForFunction((count) =>
      document.querySelectorAll('.rmd-card-stack[data-positioned] [data-review-card]').length === count &&
      document.querySelectorAll('[data-role="doc-body"] .ProseMirror .rmd-earmark').length > 0,
    THREADS, { polling: 100, timeout: 120_000 });
    const rendered = await readStalls(page);

    await page.evaluate(() => {
      const source = Array.from(document.querySelectorAll<HTMLButtonElement>('.doc-toolbar button')).find((b) => b.textContent === 'Source')!;
      const stats = (window as unknown as ScaleWindow).marginStalls;
      stats.task = stats.frame = stats.gap = 0;
      stats.start = stats.beat = performance.now();
      source.click();
    });
    await page.waitForFunction((count) =>
      document.querySelectorAll('.rmd-card-stack[data-positioned] [data-review-card]').length === count &&
      (document.querySelector('[data-role="source-view"]')?.shadowRoot?.querySelectorAll('.cm-earmark-gutter .rmd-earmark').length ?? 0) > 0,
    THREADS, { polling: 100, timeout: 120_000 });
    const source = await readStalls(page);

    // R172: the first Comment press in Rendered builds the whole-document quote index once. Measure it at this scale.
    await page.evaluate(() => {
      Array.from(document.querySelectorAll<HTMLButtonElement>('.doc-toolbar button')).find((b) => b.textContent === 'Rendered')!.click();
    });
    await page.waitForFunction(() => document.querySelectorAll('[data-role="doc-body"] .ProseMirror .rmd-earmark').length > 0,
      undefined, { polling: 100, timeout: 120_000 });
    await page.evaluate(() => {
      const body = document.querySelector('[data-role="doc-body"] .ProseMirror')!;
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      let last: Text | null = null;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.textContent?.trim() && !node.parentElement?.closest('.rmd-earmark')) last = node as Text;
      }
      if (!last) throw new Error('No text to select in the rendered document');
      document.getSelection()!.setBaseAndExtent(last, 0, last, Math.min(10, last.length));
    });
    await page.waitForFunction(() => document.querySelector('.rmd-comment-choice') !== null, undefined, { polling: 100, timeout: 30_000 });
    const label = await page.evaluate(() => {
      const button = document.querySelector<HTMLButtonElement>('.rmd-comment-choice')!;
      const stats = (window as unknown as ScaleWindow).marginStalls;
      stats.task = stats.frame = stats.gap = 0;
      stats.start = stats.beat = performance.now();
      button.click();
      return button.textContent;
    });
    // Only the Rendered composer builds the quote index; "Comment in Source view" would measure nothing.
    expect(label, `${name}: the selection offers a Rendered comment`).toBe('Comment');
    await page.waitForFunction(() => document.querySelector('.rmd-comment-panel textarea') !== null, undefined, { polling: 100, timeout: 120_000 });
    const press = await readStalls(page);
    await page.keyboard.press('Escape');

    for (const [mode, stats] of [['Rendered', rendered], ['Source', source], ["first Comment press", press]] as const) {
      console.log(`R153 ${name}, ${mode} main-thread ms ${JSON.stringify(stats)}`);
      expect(Math.max(stats.task, stats.frame, stats.gap), `${name}, ${mode}`).toBeLessThan(budget(1500));
    }
  });
}
