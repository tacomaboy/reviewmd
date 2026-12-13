/// <reference lib="dom" />
import { expect, test } from '@playwright/test';
import { fixturePrs } from '../mock-github/fixtures.ts';
import { serveBuilt, serveFileText, signIn, watch } from './built-app';
import { E2E_APP_ORIGIN } from './origins';

test.describe.configure({ mode: 'serial' });

test('cards stay beside their anchors or stack within 4 px in Rendered and Source views', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 600 });
  await serveBuilt(page.context());
  const seen = await watch(page);
  await signIn(page);
  await page.goto('/#/acme/docs/pull/1?file=docs%2Fspec.md');
  const cards = page.locator('[data-review-card]');
  await expect(cards).toHaveCount(5);
  for (const mode of ['Rendered', 'Source', 'Rendered']) {
    await page.getByRole('button', { name: mode, exact: true }).click();
    const view = page.locator(mode === 'Source' ? '[data-role="source-view"]' : '[data-role="doc-body"]');
    await expect(view.locator('.rmd-hl[data-thread="PRRT_anchor"]')).not.toHaveCount(0);
    const draft = page.locator('[data-review-card="PRRT_draft"]');
    await draft.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    if (mode === 'Source') {
      await expect(view.locator('.cm-earmark-gutter').getByLabel('1 draft comment')).toBeVisible();
    }
    await expect.poll(async () => cards.evaluateAll((all, source) => {
      const root = source ? document.querySelector('[data-role="source-view"]')?.shadowRoot : document.querySelector('[data-role="doc-body"]');
      let bottom = -Infinity;
      let maxDelta = 0;
      for (const card of all) {
        const id = card.getAttribute('data-review-card');
        const mark = root?.querySelector(`.rmd-hl[data-thread="${id}"]`);
        // Proposals can share a visible span with a more specific quote.
        const anchor = mark ?? root?.querySelector(`[data-earmark-thread="${id}"]`);
        if (anchor) {
          const top = anchor.getBoundingClientRect().top;
          const box = card.getBoundingClientRect();
          maxDelta = Math.max(maxDelta, Math.abs(box.top - Math.max(top, bottom + 8)));
        }
        bottom = card.getBoundingClientRect().bottom;
      }
      return maxDelta;
    }, mode === 'Source')).toBeLessThanOrEqual(4);
    await view.locator('.rmd-hl[data-thread="PRRT_anchor"]').first().click();
    await expect(page.locator('[data-review-card="PRRT_anchor"] :focus')).toHaveCount(1);
  }
  await page.getByLabel('Show resolved').check();
  await expect(page.locator('[data-review-card="PRRT_resolved"]')).toBeVisible();
  expect(seen.enforced).toEqual([]);
  expect(seen.console).toEqual([]);
});

test('2,000 threads on one line stay under the 1,500 ms main-thread bar in the built app', async ({ page }) => {
  await serveBuilt(page.context());
  await serveFileText(page.context(), () => `# Guide\n\n${'A long paragraph holds all of the comments. '.repeat(125)}\n`);
  const pr = fixturePrs().find((p) => p.owner === 'acme' && p.repo === 'docs' && p.number === 1)!;
  const base = pr.threads.find((t) => t.id === 'PRRT_line')!;
  await page.context().route(`${E2E_APP_ORIGIN}/api/gh/op`, async (route) => {
    const request = route.request().postDataJSON() as { op: string; vars: { after?: string } } | null;
    if (request?.op !== 'listThreads') { await route.fallback(); return; }
    const start = Number(request.vars.after ?? '0');
    const end = start + 50;
    const nodes = Array.from({ length: 50 }, (_, index) => ({
      ...base, id: `PRRT_bulk_${start + index}`,
      comments: { nodes: Array.from({ length: 4 }, (_, i) => ({
        ...base.comments[0], id: `PRRC_bulk_${start + index}_${i}`, body: 'A review comment.', bodyHTML: '<p>A review comment.</p>',
      })) },
    }));
    const reviewThreads = { nodes, pageInfo: { endCursor: end < 2000 ? String(end) : null, hasNextPage: end < 2000 } };
    await route.fulfill({ json: { data: { repository: { pullRequest: { reviewThreads } } } }, headers: { 'X-RMD-Raw': '1' } });
  });
  await page.addInitScript(() => {
    const w = window as unknown as { marginStalls: { start: number; task: number; frame: number; gap: number; beat: number } };
    w.marginStalls = { start: Infinity, task: 0, frame: 0, gap: 0, beat: performance.now() };
    const stats = w.marginStalls;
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
  await signIn(page);
  await page.evaluate(() => {
    const stats = (window as unknown as { marginStalls: { start: number; beat: number } }).marginStalls;
    stats.start = stats.beat = performance.now();
    location.hash = '/acme/docs/pull/1?file=docs%2Fguide.md';
  });
  await page.waitForFunction(() => document.querySelectorAll('[data-review-card]').length === 2000 &&
    !!document.querySelector('.rmd-comment-body > p'), null, { polling: 100, timeout: 20_000 });
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 10)))));
  await page.waitForTimeout(1000);
  const stalls = await page.evaluate(() => {
    const { task, frame, gap, beat } = (window as unknown as { marginStalls: { task: number; frame: number; gap: number; beat: number } }).marginStalls;
    return { task, frame, gap: Math.max(gap, performance.now() - beat) };
  });
  console.log(`R140 main-thread ms ${JSON.stringify(stalls)}`);
  expect(Math.max(stalls.task, stalls.frame, stalls.gap)).toBeLessThan(1500);
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(page.locator('.cm-earmark-gutter').getByLabel('8000 comments', { exact: true })).toBeVisible();
});
