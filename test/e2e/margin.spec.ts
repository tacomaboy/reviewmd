/// <reference lib="dom" />
import { expect, test } from '@playwright/test';
import { fixturePrs, LONG_THREAD, LONG_THREAD_ROOT } from '../mock-github/fixtures.ts';
import { budget, TIMING_TRACE } from './budget';
import { serveBuilt, serveFileText, signIn, watch } from './built-app';
import { E2E_APP_ORIGIN } from './origins';

test.describe.configure({ mode: 'serial' });
test.use({ trace: TIMING_TRACE });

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
        // Two proposals on one heading draw one shared highlight, which names only one of them; the other card is found
        // by its earmark. In Rendered the earmark and the highlight carry the same data-review-pos, and the card lines up
        // with the highlighted text there, as every other card does. The earmark itself sits at the top of the line box,
        // above the text by the line's half-leading, which depends on the font: 3 px for this heading in Segoe UI
        // (Windows), 5 px in DejaVu Sans (Linux). Source's gutter earmark carries no position and is measured itself.
        const earmark = root?.querySelector(`[data-earmark-thread="${id}"]`);
        const pos = earmark?.getAttribute('data-review-pos');
        const anchor = mark ?? (pos ? root?.querySelector(`.rmd-hl[data-review-pos="${pos}"]`) : null) ?? earmark;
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
      comments: { totalCount: 4, nodes: Array.from({ length: 4 }, (_, i) => ({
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
  expect(Math.max(stalls.task, stalls.frame, stalls.gap)).toBeLessThan(budget(1500));
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(page.locator('.cm-earmark-gutter').getByLabel('8000 comments', { exact: true })).toBeVisible();
});

// F-9: comment HTML is drawn in a card beside the document. However a commenter sizes, aligns or fills it, nothing of it
// may paint over the document or take its clicks, and the page must not scroll sideways because of it.
const LAYOUT_BODIES = [
  '<table align="right" width="2500"><tr><td height="3000"><a href="https://evil.example/">Click here</a> text</td></tr></table>',
  `<table align="right"><tr><td>${'W'.repeat(400)}</td></tr></table><p>After a right-aligned table holding one long word.</p>`,
  `<table><tr><td><pre><code>${'wide '.repeat(600)}</code></pre></td></tr></table>`,
  `<hr width="5000"><p align="center">Centred</p><div align="right">${'Long-word-'.repeat(120)}</div>`,
  `<table align="left" width="1800"><tr><td width="1800">${'cell '.repeat(50)}</td></tr></table>`,
];

test('F-9: nothing in a comment paints or takes clicks outside its card, however its HTML is sized or aligned', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await serveBuilt(page.context());
  const seen = await watch(page);
  await serveFileText(page.context(), () => `# Guide\n\n${'The document under the cards keeps its own clicks. '.repeat(60)}\n\n${'More text. '.repeat(200)}\n`);
  const pr = fixturePrs().find((p) => p.owner === 'acme' && p.repo === 'docs' && p.number === 1)!;
  const base = pr.threads.find((t) => t.id === 'PRRT_line')!;
  const threads = [LAYOUT_BODIES.slice(0, 3), LAYOUT_BODIES.slice(3)].map((bodies, t) => ({
    ...base, id: `PRRT_layout_${t}`,
    comments: { totalCount: bodies.length, nodes: bodies.map((bodyHTML, i) => ({ ...base.comments[0], id: `PRRC_layout_${t}_${i}`, body: 'A comment.', bodyHTML })) },
  }));
  await page.context().route(`${E2E_APP_ORIGIN}/api/gh/op`, async (route) => {
    const request = route.request().postDataJSON() as { op: string } | null;
    if (request?.op !== 'listThreads') { await route.fallback(); return; }
    const reviewThreads = { nodes: threads, pageInfo: { endCursor: null, hasNextPage: false } };
    await route.fulfill({ json: { data: { repository: { pullRequest: { reviewThreads } } } }, headers: { 'X-RMD-Raw': '1' } });
  });
  await signIn(page);
  await page.goto('/#/acme/docs/pull/1?file=docs%2Fguide.md');
  const bodies = page.locator('[data-review-card^="PRRT_layout"] .rmd-comment-body[data-body="html"]');
  await expect(bodies).toHaveCount(LAYOUT_BODIES.length);
  await expect(page.locator('[data-review-card^="PRRT_layout"] .rmd-comment-body a', { hasText: 'Click here' })).toHaveCount(1);

  // What each element of a comment can paint: its box, cut by every box above it (up to the card) that clips.
  const escapes = await page.evaluate(() => {
    const out: string[] = [];
    for (const card of Array.from(document.querySelectorAll('[data-review-card^="PRRT_layout"]'))) {
      const box = card.getBoundingClientRect();
      for (const el of Array.from(card.querySelectorAll('.rmd-comment-body, .rmd-comment-body *'))) {
        const r = el.getBoundingClientRect();
        let [left, top, right, bottom] = [r.left, r.top, r.right, r.bottom];
        for (let a = el.parentElement; a !== null && a !== card; a = a.parentElement) {
          const style = getComputedStyle(a);
          if (style.overflowX === 'visible' && style.overflowY === 'visible' && !/paint|strict|content/.test(style.contain)) continue;
          const c = a.getBoundingClientRect();
          [left, top, right, bottom] = [Math.max(left, c.left), Math.max(top, c.top), Math.min(right, c.right), Math.min(bottom, c.bottom)];
        }
        if (right <= left || bottom <= top) continue;
        if (left < box.left - 0.5 || right > box.right + 0.5 || top < box.top - 0.5 || bottom > box.bottom + 0.5) {
          out.push(`${card.getAttribute('data-review-card')} ${el.localName}: ${[left, top, right, bottom].map(Math.round).join(',')} outside ${[box.left, box.top, box.right, box.bottom].map(Math.round).join(',')}`);
        }
      }
    }
    return out;
  });
  expect(escapes).toEqual([]);

  // The document beside each card still takes its own clicks, and the page does not scroll sideways.
  for (const id of ['PRRT_layout_0', 'PRRT_layout_1']) {
    const card = page.locator(`[data-review-card="${id}"]`);
    await card.scrollIntoViewIfNeeded();
    const hits = await card.evaluate((el) => {
      const doc = document.querySelector('[data-role="doc-body"]')!.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const out: string[] = [];
      for (let y = Math.max(box.top, 0) + 4; y < Math.min(box.bottom, window.innerHeight) - 4; y += 24) {
        for (let x = doc.left + 4; x < doc.right - 4; x += 24) {
          const hit = document.elementFromPoint(x, y);
          if (hit?.closest('[data-review-card]')) out.push(`${Math.round(x)},${Math.round(y)} ${hit.localName}`);
        }
      }
      return out;
    });
    expect(hits, id).toEqual([]);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  expect(seen.enforced).toEqual([]);
  expect(seen.console).toEqual([]);
});

// R294: a comment can hold the table that took a Firefox tab past 15 GB (R292, 624 cells spanning 1,000 columns and
// 65,534 rows). The comments on the page share a table budget the size of a document's; a body whose tables pass what is
// left is shown as its text, in every browser, and one spanning the whole budget is still drawn.
test('R294: comment tables share the page\'s table budget; a body past what is left is shown as its text', async ({ page }) => {
  await serveBuilt(page.context());
  const seen = await watch(page);
  const pr = fixturePrs().find((p) => p.owner === 'acme' && p.repo === 'docs' && p.number === 1)!;
  const base = pr.threads.find((t) => t.id === 'PRRT_line')!;
  const bodies = [
    ['A hostile table.', '<table><tr>' + '<td colspan="1000" rowspan="65534">x</td>'.repeat(624) + '</tr></table>'],
    ['The whole budget.', '<table><tr><td colspan="1000" rowspan="1200">The whole budget</td></tr></table>'],
    ['A small table after it.', '<table><tr><td>a</td><td>b</td></tr></table>'],
  ];
  const thread = {
    ...base, id: 'PRRT_tables',
    comments: { totalCount: bodies.length, nodes: bodies.map(([body, bodyHTML], i) => ({ ...base.comments[0], id: `PRRC_tables_${i}`, body, bodyHTML })) },
  };
  await page.context().route(`${E2E_APP_ORIGIN}/api/gh/op`, async (route) => {
    const request = route.request().postDataJSON() as { op: string } | null;
    if (request?.op !== 'listThreads') { await route.fallback(); return; }
    const reviewThreads = { nodes: [thread], pageInfo: { endCursor: null, hasNextPage: false } };
    await route.fulfill({ json: { data: { repository: { pullRequest: { reviewThreads } } } }, headers: { 'X-RMD-Raw': '1' } });
  });
  await signIn(page);
  await page.goto('/#/acme/docs/pull/1?file=docs%2Fguide.md');
  const card = page.locator('[data-review-card="PRRT_tables"]');
  await expect(card.locator('.rmd-comment-body[data-body]')).toHaveCount(bodies.length);
  expect(await card.locator('.rmd-comment-body').evaluateAll((els) => els.map((el) => el.getAttribute('data-body')))).toEqual(['plain', 'html', 'plain']);
  await expect(card.locator('td')).toHaveText(['The whole budget']);
  await expect(card).toContainText('A hostile table.');
  await expect(card).toContainText('A small table after it.');
  await expect(page.locator('[data-role="doc-body"]')).toBeVisible();
  expect(seen.enforced).toEqual([]);
  expect(seen.console).toEqual([]);
});

test('R293: a thread longer than one read shows its first comment and its latest 100, and says how many replies are only on GitHub', async ({ page }) => {
  await serveBuilt(page.context());
  const seen = await watch(page);
  await signIn(page);
  await page.goto('/#/acme/long-thread/pull/1');
  await expect(page.locator('.file-list li', { hasText: 'docs/guide.md' })).toContainText('130 comments');
  await page.goto('/#/acme/long-thread/pull/1?file=docs%2Fguide.md');
  const card = page.locator(`[data-review-card="${LONG_THREAD}"]`);
  await expect(card).toContainText(LONG_THREAD_ROOT);
  const note = card.locator('.rmd-thread-skipped');
  await expect(note).toHaveText("29 older replies aren't shown here. Open on GitHub");
  await expect(note.getByRole('link', { name: 'Open on GitHub' })).toHaveAttribute('href', /^https:\/\/github\.com\/acme\/long-thread\/pull\/1#discussion_r[1-9]\d*$/);
  await expect(card).toContainText('Reply 129');
  await card.getByRole('button', { name: 'Show 97 earlier replies' }).click();
  const bodies = card.locator('.rmd-comment-body');
  await expect(bodies).toHaveCount(101);
  await expect(bodies.nth(0)).toHaveText(LONG_THREAD_ROOT);
  await expect(bodies.nth(1)).toHaveText('Reply 30');
  await expect(bodies.nth(100)).toHaveText('Reply 129');
  expect(seen.enforced).toEqual([]);
  expect(seen.console).toEqual([]);
});
