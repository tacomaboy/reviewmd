/// <reference lib="dom" />
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { MOCK_GITHUB_ORIGIN } from '../mock-github/app.ts';
import { BOMB_SHA, CAMO_IMAGE, HEAD_OID, IMAGE_DOCS, IMAGE_PR, MAPPED_IMAGE, UNMAPPED_IMAGE } from '../mock-github/fixtures.ts';
import { solidPng } from '../mock-github/image-fixtures.ts';
import { budget, TIMING_TRACE } from './budget';
import { expectNoReports, serveBuilt, signIn, watch, watchWorkerWeight, type Seen, type Served } from './built-app';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './origins';

const LIMIT_MS = budget(1500);
const LIST = `/#/${IMAGE_PR.owner}/${IMAGE_PR.repo}/pull/${IMAGE_PR.number}`;
const ASSETS = `https://github.com/${IMAGE_PR.owner}/${IMAGE_PR.repo}/blob/${HEAD_OID}/docs/assets`;
const BLOB = /^blob:[^\s,]+$/;

type Measurements = {
  __longest: number; __loaf: number; __gap: number; __beat: number; __resetAt: number; __reset(): void;
  __workerWeight: number | null; __objectUrls: number;
};
type GatewayCall = { op: string; vars: { path?: string; sha?: string; text?: string } };

let context: BrowserContext;
let page: Page;
let served: Served;
let seen: Seen;
const offOrigin: string[] = [];
const unexpectedImages: string[] = [];
const camoRequests: string[] = [];
const calls: GatewayCall[] = [];

// Use one sign-in for this spec, as in hostile-input.spec.ts.
test.describe.configure({ mode: 'serial' });
test.use({ trace: TIMING_TRACE });

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext({ baseURL: E2E_APP_ORIGIN, colorScheme: 'light' });
  page = await context.newPage();
  served = await serveBuilt(context, { enforceTrustedTypes: true });
  seen = await watch(page);
  await watchWorkerWeight(page);

  const localOrigins = new Set([E2E_APP_ORIGIN, E2E_VAULT_ORIGIN, MOCK_GITHUB_ORIGIN]);
  const isOffOrigin = (url: URL) => /^https?:$/.test(url.protocol) && !localOrigins.has(url.origin) && url.href !== CAMO_IMAGE;
  await context.route(isOffOrigin, (route) => route.abort());
  context.on('request', (request) => {
    const url = new URL(request.url());
    if (isOffOrigin(url)) offOrigin.push(url.href);
    if (url.href === CAMO_IMAGE) camoRequests.push(url.href);
    else if (request.resourceType() === 'image' && /^https?:$/.test(url.protocol)) unexpectedImages.push(url.href);
    if (url.origin === E2E_APP_ORIGIN && url.pathname === '/api/gh/op' && request.method() === 'POST') {
      calls.push(request.postDataJSON() as GatewayCall);
    }
  });

  await page.addInitScript(() => {
    const w = window as unknown as Measurements;
    w.__reset = () => {
      w.__resetAt = performance.now();
      w.__longest = 0;
      w.__loaf = 0;
      w.__gap = 0;
      w.__beat = w.__resetAt;
    };
    w.__reset();
    setInterval(() => {
      const now = performance.now();
      w.__gap = Math.max(w.__gap, now - w.__beat);
      w.__beat = now;
    }, 4);
    // A frame can be presented late. Charge it to the phase in which it started.
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (e.startTime >= w.__resetAt && e.duration > w.__longest) w.__longest = e.duration;
    }).observe({ type: 'longtask', buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (e.startTime >= w.__resetAt && e.duration > w.__loaf) w.__loaf = e.duration;
    }).observe({ type: 'long-animation-frame', buffered: true });

    w.__objectUrls = 0;
    const createObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (object) => {
      w.__objectUrls++;
      return createObjectURL(object);
    };
  });
  await signIn(page);
  // signIn blocks real GitHub hosts. Install this one response afterward so only its exact camo URL is served.
  const camoPng = Buffer.from(await solidPng(1, 1));
  await context.route(CAMO_IMAGE, (route) => route.fulfill({ contentType: 'image/png', body: camoPng }));
  await nothingBlocked();
});

test.afterAll(async () => { await context?.close(); });

test.beforeEach(() => {
  calls.length = 0;
  camoRequests.length = 0;
});

const resetLongest = () => page.evaluate(() => { (window as unknown as Measurements).__reset(); });
const editor = () => page.locator('[data-role="doc-body"] .ProseMirror');

async function open(path: string): Promise<Locator> {
  await page.goto(LIST);
  const file = page.locator('li', { hasText: path }).getByRole('link');
  await expect(file).toBeVisible();
  await page.evaluate(() => { (window as unknown as Measurements).__workerWeight = null; });
  await resetLongest();
  await file.click();
  await expect(editor()).toBeVisible({ timeout: 30_000 });
  return editor();
}

/** Wait for layout, paint, the overdue heartbeat tick and observer deliveries, as in hostile-input.spec.ts. */
async function record(phase: string): Promise<number> {
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 10)))));
  await page.waitForTimeout(1000);
  const { lt, loaf, gap } = await page.evaluate(() => {
    const w = window as unknown as Measurements;
    return { lt: Math.round(w.__longest), loaf: Math.round(w.__loaf), gap: Math.round(Math.max(w.__gap, performance.now() - w.__beat)) };
  });
  console.log(`IMAGE LONGTASKS ${JSON.stringify({ phase, lt, loaf, gap })}`);
  return Math.max(lt, loaf, gap);
}

async function nothingBlocked(): Promise<void> {
  await expectNoReports(page, served);
  expect(seen.enforced).toEqual([]);
  expect(seen.reportOnly).toEqual([]);
  expect(seen.console).toEqual([]);
  expect(offOrigin).toEqual([]);
  expect(unexpectedImages).toEqual([]);
}

async function loaded(img: Locator, src: string | RegExp, width: number, height: number): Promise<void> {
  await expect(img).toHaveAttribute('src', src);
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete ? [el.naturalWidth, el.naturalHeight] : null))
    .toEqual([width, height]);
}

async function placeholder(link: Locator, href: string): Promise<void> {
  await expect(link).toHaveAttribute('href', href);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
}

async function expectWorkerWeight(doc: Locator): Promise<void> {
  const { nodes, weight } = await doc.evaluate((root) => {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_ALL);
    let nodes = 1;
    while (walk.nextNode() !== null) nodes++;
    return { nodes, weight: (window as unknown as Measurements).__workerWeight };
  });
  expect(weight).toBeGreaterThan(0);
  expect(nodes).toBe(weight);
}

test('image sources and placeholders work under CSP and Trusted Types', async () => {
  const doc = await open(IMAGE_DOCS.formats);
  const png = doc.locator('img[alt="Relative PNG"]');
  await loaded(png, BLOB, 2, 3);
  const svg = doc.locator('img[alt="Relative SVG"]');
  const svgPrefix = 'data:image/svg+xml;base64,';
  await loaded(svg, /^data:image\/svg\+xml;base64,/, 5, 7);
  const markup = Buffer.from((await svg.getAttribute('src'))!.slice(svgPrefix.length), 'base64').toString('utf8');
  expect(markup).toContain('<rect');
  expect(markup).not.toMatch(/<script\b|\sonload\s*=/i);
  await loaded(doc.locator('img[alt="Mapped external"]'), CAMO_IMAGE, 1, 1);

  const unmapped = doc.locator('[data-node="image"]', { hasText: 'Image not shown: Unmapped external' });
  await placeholder(unmapped, UNMAPPED_IMAGE);
  await expect(unmapped.locator('img')).toHaveCount(0);
  const escaping = doc.locator('[data-node="image"]', { hasText: 'Image not shown: Escaping path' });
  await expect(escaping).toBeVisible();
  await expect(escaping).not.toHaveAttribute('href');
  await expect(escaping.locator('img')).toHaveCount(0);

  const preview = doc.locator('[data-role="html-preview"]');
  const centered = preview.locator('p[align="center"] img[alt="Centered logo"]');
  await centered.scrollIntoViewIfNeeded();
  // The Markdown image and the preview share the repository blob.
  await expect(centered).toHaveAttribute('src', (await png.getAttribute('src'))!);
  const picture = preview.locator('picture');
  await picture.scrollIntoViewIfNeeded();
  const responsive = picture.locator('img[alt="Responsive logo"]');
  await expect(responsive).toHaveAttribute('src', BLOB);
  for (const [scheme, width] of [['light', 3], ['dark', 4]] as const) {
    const source = picture.locator(`source[media="(prefers-color-scheme: ${scheme})"]`);
    await expect(source).toHaveAttribute('srcset', BLOB);
    const address = await source.getAttribute('srcset');
    await page.emulateMedia({ colorScheme: scheme });
    await expect.poll(() => responsive.evaluate((el: HTMLImageElement) => [el.currentSrc, el.naturalWidth]))
      .toEqual([address, width]);
  }
  const missing = preview.locator('img[alt="Missing preview image"]');
  await missing.scrollIntoViewIfNeeded();
  await placeholder(preview.locator('a', { has: page.locator('img[alt="Missing preview image"]') }), `${ASSETS}/missing.png`);
  await expect(missing).not.toHaveAttribute('src');
  await expect(doc.locator('img[src], source[srcset]')).toHaveCount(7);
  await expect(doc.locator('img[srcset], source[src]')).toHaveCount(0);

  expect(camoRequests).toEqual([CAMO_IMAGE]);
  const batches = calls.filter(({ op }) => op === 'renderMarkdown');
  expect(batches).toHaveLength(1);
  expect(batches[0]?.vars.text).toContain(MAPPED_IMAGE);
  expect(batches[0]?.vars.text).toContain(UNMAPPED_IMAGE);
  expect(calls.filter(({ op }) => op === 'resolvePath').map(({ vars }) => vars.path).sort()).toEqual([
    'docs/assets/dark.png', 'docs/assets/diagram.svg', 'docs/assets/light.png', 'docs/assets/missing.png', 'docs/assets/pixel.png',
  ]);
  await nothingBlocked();
});

test('the 200th image loads lazily and the 201st stays a placeholder within the stall limit', async () => {
  const doc = await open(IMAGE_DOCS.cap);
  const slots = doc.locator('[data-node="image"]');
  await expect(slots).toHaveCount(201);
  await loaded(slots.first().locator('img'), BLOB, 2, 3);
  expect(await record('open the 201-image file')).toBeLessThan(LIMIT_MS);
  const lastAllowedPath = 'docs/assets/last-allowed.png';
  const resolved = () => calls.filter(({ op }) => op === 'resolvePath').map(({ vars }) => vars.path);
  expect(resolved()).not.toContain(lastAllowedPath);
  await expect(slots.nth(199).locator('img')).toHaveCount(0);
  await expectWorkerWeight(doc);

  await resetLongest();
  await slots.last().scrollIntoViewIfNeeded();
  await loaded(slots.nth(199).locator('img[alt="Slot 200"]'), BLOB, 5, 2);
  await placeholder(slots.last(), `${ASSETS}/over-cap.png`);
  expect(await record('scroll to images 200 and 201')).toBeLessThan(LIMIT_MS);
  await expect(slots.last().locator('img')).toHaveCount(0);
  expect(resolved()).toContain(lastAllowedPath);
  expect(resolved()).not.toContain('docs/assets/over-cap.png');
  await expectWorkerWeight(doc);
  await nothingBlocked();
});

test('a valid compressed PNG above the pixel cap becomes a placeholder before decode', async () => {
  const objectUrls = () => page.evaluate(() => (window as unknown as Measurements).__objectUrls);
  const before = await objectUrls();
  const blob = page.waitForResponse((response) => {
    const request = response.request();
    if (response.url() !== `${E2E_APP_ORIGIN}/api/gh/op` || request.method() !== 'POST') return false;
    const call = request.postDataJSON() as GatewayCall;
    return call.op === 'getImageBlob' && call.vars.sha === BOMB_SHA;
  });
  const [doc, response] = await Promise.all([open(IMAGE_DOCS.bomb), blob]);
  expect(response.ok()).toBe(true);
  expect(await response.headerValue('x-rmd-raw')).toBe('1');
  const rejected = doc.locator('[data-node="image"]', { hasText: 'Image not shown: Large compressed PNG' });
  await placeholder(rejected, `${ASSETS}/large.png`);
  expect(await record('open the over-cap PNG')).toBeLessThan(LIMIT_MS);
  await expect(rejected.locator('img')).toHaveCount(0);
  expect(await objectUrls()).toBe(before);
  await nothingBlocked();
});

// F-21: as on GitHub, no image is wider than the document column: a 3,000 px screenshot, in Markdown or in a preview,
// and an SVG that declares 60,000 x 60,000 px are drawn inside it, keep their shape, and the page does not scroll
// sideways. F-44: nothing in an SVG image moves; its other styles stay.
test('F-21, F-44: wide and huge images stay inside the document column; an animated SVG is drawn still', async () => {
  const doc = await open(IMAGE_DOCS.wide);
  const wide = doc.locator('img[alt="Wide screenshot"]');
  await loaded(wide, BLOB, 3000, 40);
  const huge = doc.locator('img[alt="Huge drawing"]');
  await huge.scrollIntoViewIfNeeded();
  await loaded(huge, /^data:image\/svg\+xml;base64,/, 60000, 60000);
  const preview = doc.locator('[data-role="html-preview"] img[alt="Wide preview image"]');
  await preview.scrollIntoViewIfNeeded();
  await loaded(preview, BLOB, 3000, 40);
  const column = (await page.locator('[data-role="doc-body"]').boundingBox())!;
  for (const img of [wide, huge, preview]) {
    const box = (await img.boundingBox())!;
    expect(box.x, await img.getAttribute('alt') ?? '').toBeGreaterThanOrEqual(column.x - 0.5);
    expect(box.x + box.width, await img.getAttribute('alt') ?? '').toBeLessThanOrEqual(column.x + column.width + 0.5);
    expect(box.width).toBeGreaterThan(100);
  }
  const square = (await huge.boundingBox())!;
  expect(Math.abs(square.height - square.width)).toBeLessThan(1.5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

  const animated = doc.locator('img[alt="Animated drawing"]');
  await animated.scrollIntoViewIfNeeded();
  await loaded(animated, /^data:image\/svg\+xml;base64,/, 40, 40);
  const markup = Buffer.from((await animated.getAttribute('src'))!.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8');
  expect(markup).not.toMatch(/keyframes|animation|transition|<animate|<set\b/i);
  expect(markup).toMatch(/\.spin\s*\{\s*fill:/);
  await nothingBlocked();
});
