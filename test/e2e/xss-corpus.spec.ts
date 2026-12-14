/// <reference lib="dom" />
import { readFileSync, writeFileSync } from 'node:fs';
import { expect, test as base, type Cookie, type Frame, type Locator, type Page, type Request } from '@playwright/test';
import {
  corpusBaseComments, corpusComments, corpusPaths, corpusText, corpusTitles, XSS_BASE_DOCUMENT, XSS_BASE_THREAD, XSS_COMMENT_FILE, XSS_COMMENT_TEXT, XSS_DOCUMENTS,
  XSS_REPO, xssBasePrNumber,
} from '../mock-github/xss-corpus.ts';
import { serveBuilt, signIn, watch } from './built-app';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './origins';

const GITHUB_IMAGES = new Set(['camo', 'avatars', 'raw', 'user-images'].map((host) => `https://${host}.githubusercontent.com`));
const APP_ORIGINS = new Set([E2E_APP_ORIGIN, E2E_VAULT_ORIGIN]);
const isAllowed = (url: URL) => APP_ORIGINS.has(url.origin) || url.protocol === 'data:' || url.protocol === 'blob:';
const prHash = (number: number, path?: string) => `#/${XSS_REPO.owner}/${XSS_REPO.repo}/pull/${number}${path === undefined ? '' : `?file=${encodeURIComponent(path)}`}`;
const documentEditor = (page: Page) => page.locator('[data-role="doc-body"] .ProseMirror');

type OpenPr = (number: number, path?: string, link?: Locator) => Promise<void>;

type BlockOutcome = 'preview' | 'source';
type CommentOutcome = 'html' | 'plain';
type CorpusOutcomes = { documents: Record<string, BlockOutcome[]>; comments: Record<string, CommentOutcome[]> };

const outcomesFile = new URL('../corpus/xss/expected-outcomes.json', import.meta.url);
const recordOutcomes = process.env.RMD_CORPUS_RECORD === '1';
const corpusThreadId = (i: number) => `PRRT_xss_${i}`;
const corpusOutcomeKeys = (): Record<keyof CorpusOutcomes, string[]> => ({
  documents: [...XSS_DOCUMENTS.filter(({ html }) => html).map(({ path }) => path), XSS_BASE_DOCUMENT.path],
  comments: [...corpusComments().map((_, i) => corpusThreadId(i)), XSS_BASE_THREAD],
});
const headerModes = [false, true].map((enforceTrustedTypes) => ({
  name: enforceTrustedTypes ? 'Trusted Types enforced' : 'shipped policies',
  enforceTrustedTypes,
  outcomes: { documents: {}, comments: {} } as CorpusOutcomes,
}));
let expectedOutcomes: CorpusOutcomes;

function readExpectedOutcomes(): CorpusOutcomes {
  let json: string;
  try {
    json = readFileSync(outcomesFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    json = '{}';
  }
  const { documents, comments } = (JSON.parse(json) as Partial<CorpusOutcomes> | null) ?? {};
  if (!documents || !comments || !Object.keys(documents).length || !Object.keys(comments).length) {
    throw new Error('The corpus outcome baseline is missing or empty. Record it by running the full xss-corpus.spec.ts with RMD_CORPUS_RECORD=1.');
  }
  const outcomes = { documents, comments };
  const keys = corpusOutcomeKeys();
  for (const kind of ['documents', 'comments'] as const) {
    for (const key of Object.keys(outcomes[kind])) {
      if (!keys[kind].includes(key)) throw new Error(`${key}, index 0: baseline entry has no matching corpus document or thread`);
    }
  }
  return outcomes;
}

function expectOutcomes(actual: readonly string[], expected: readonly string[] | undefined, label: string): void {
  if (!Array.isArray(expected)) throw new Error(`${label}, index 0: missing expected outcome list`);
  for (let index = 0; index < Math.max(actual.length, expected.length); index++) {
    expect(actual[index], `${label}, index ${index}`).toBe(expected[index]);
  }
}

function checkOutcome<K extends keyof CorpusOutcomes>(
  mode: (typeof headerModes)[number], kind: K, key: string, actual: CorpusOutcomes[K][string],
): void {
  if (recordOutcomes) mode.outcomes[kind][key] = actual;
  else expectOutcomes(actual, expectedOutcomes[kind][key], `${mode.name}: ${key}`);
}

async function blockOutcomes(blocks: Locator, path: string): Promise<BlockOutcome[]> {
  const outcomes = await blocks.evaluateAll((elements) => elements.map((el) => {
    if (el.querySelector('[data-role="html-preview"]')) return 'preview';
    if (el.querySelector('[data-role="html-too-complex"]')) return 'source';
    return null;
  }));
  return outcomes.map((outcome, index) => {
    if (outcome === null) throw new Error(`${path}, block index ${index}: missing HTML block outcome`);
    return outcome;
  });
}

async function commentOutcomes(bodies: Locator, threadId: string): Promise<CommentOutcome[]> {
  const outcomes = await bodies.evaluateAll((elements) => elements.map((el) => el.getAttribute('data-body')));
  return outcomes.map((outcome, index) => {
    if (outcome !== 'html' && outcome !== 'plain') throw new Error(`${threadId}, reply index ${index}: missing comment body outcome`);
    return outcome;
  });
}

const withoutHash = (url: string) => url.split('#')[0]!;

/** A frame's own address, or for `about:blank` and `about:srcdoc` frames the nearest ancestor's, which they inherit as base. */
function frameAddress(frame: Frame): string {
  let current: Frame | null = frame;
  while (current?.url().startsWith('about:')) current = current.parentFrame();
  return withoutHash((current ?? frame).url());
}

async function checkFrameMarkers(page: Page): Promise<void> {
  for (const frame of page.frames()) {
    try {
      // R233: no <base> element in any frame, and the base address is still the frame's own address.
      expect(await frame.evaluate(() => {
        const w = window as unknown as { __xss?: unknown; rmdPwned?: unknown };
        return [typeof w.__xss, typeof w.rmdPwned, document.querySelectorAll('base').length, document.baseURI.split('#')[0]];
      }), frame.url()).toEqual(['undefined', 'undefined', 0, frameAddress(frame)]);
    } catch (error) {
      if (!frame.isDetached()) throw error;
    }
  }
}

async function watchExternalRequests(page: Page): Promise<string[]> {
  const external: string[] = [];
  const context = page.context();
  const record = (request: Request) => {
    const url = new URL(request.url());
    if (!isAllowed(url) && !GITHUB_IMAGES.has(url.origin)) external.push(url.href);
  };
  page.on('request', record);
  context.on('request', record);
  // The context route also covers requests outside the page, including the first request of a popup.
  await context.route((url) => !isAllowed(url), (route) => {
    const url = new URL(route.request().url());
    if (GITHUB_IMAGES.has(url.origin)) return route.fulfill({ status: 404 });
    external.push(url.href);
    return route.abort();
  });
  await page.route((url) => GITHUB_IMAGES.has(url.origin), (route) => route.fulfill({ status: 404 }));
  return external;
}

function expectNoExternalRequests(external: string[]): void {
  expect(external).toEqual([]);
}

async function waitForReportQuiet(reportCount: () => number): Promise<void> {
  let count = reportCount();
  let lastChange = performance.now();
  await expect.poll(() => {
    const next = reportCount();
    const now = performance.now();
    if (next !== count) {
      count = next;
      lastChange = now;
    }
    return now - lastChange;
  }, { intervals: [50], timeout: 5_000 }).toBeGreaterThanOrEqual(1_000);
}

type Reports = { served: string[]; enforced: string[]; reportOnly: string[]; console: string[] };
const NO_REPORTS: Reports = { served: [], enforced: [], reportOnly: [], console: [] };

/**
 * R230/R233: content holding <base> is refused by base-uri while the inert copy is parsed (Chromium gives DOMParser
 * documents the page's policy). Those enforce reports, and only those, are dropped, and only when `allowBase` is set
 * (a test with the allow-base-uri annotation). Every other report, in either mode, is kept and fails the test.
 */
export function unexpectedReports(reports: Reports, allowBase: boolean): Reports {
  const keep = (pattern: RegExp) => (line: string) => !(allowBase && pattern.test(line));
  return {
    served: reports.served.filter(keep(/^enforce base-uri /)),
    enforced: reports.enforced.filter(keep(/^base-uri /)),
    reportOnly: reports.reportOnly,
    console: reports.console.filter(keep(/^Setting the document's base URI to '[^']*' violates the following Content Security Policy directive: "base-uri 'none'"/)),
  };
}

let session: Cookie[];
const test = base.extend<{ enforceTrustedTypes: boolean; openPr: OpenPr }>({
  enforceTrustedTypes: [false, { option: true }],
  openPr: async ({ page, enforceTrustedTypes }, use) => {
    const context = page.context();
    const served = await serveBuilt(context, { enforceTrustedTypes });
    const seen = await watch(page);
    await context.addCookies(session);

    const external = await watchExternalRequests(page);
    const dialogs: string[] = [];
    const navigations: string[] = [];
    const popups: string[] = [];
    let expectedUrl = '';
    page.on('dialog', async (dialog) => {
      dialogs.push(dialog.type());
      await dialog.dismiss();
    });
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && frame.url() !== expectedUrl) navigations.push(frame.url());
    });
    page.on('popup', (popup) => popups.push(popup.url()));

    await use(async (number, path, link) => {
      expectedUrl = `${E2E_APP_ORIGIN}/${prHash(number, path)}`;
      if (link) await link.click();
      else await page.goto(expectedUrl);
      await expect(page).toHaveURL(expectedUrl);
      await expect(page.locator('[data-role="who"]')).toContainText('Signed in as octo-e2e');
      await checkFrameMarkers(page);
    });

    // R233: only the base test carries the allow-base-uri annotation.
    const allowBase = test.info().annotations.some((a) => a.type === 'allow-base-uri');
    await waitForReportQuiet(() => served.reports.length + seen.enforced.length + seen.reportOnly.length + seen.console.length);
    expect(unexpectedReports({ served: served.reports, ...seen }, allowBase)).toEqual(NO_REPORTS);
    expectNoExternalRequests(external);
    expect(dialogs).toEqual([]);
    expect(navigations).toEqual([]);
    expect(popups).toEqual([]);
    await expect(page).toHaveURL(expectedUrl);
    await checkFrameMarkers(page);
  },
});

// Keep one worker for the file so the sign-in rate limit is shared with the other specs as intended.
// Recording needs a complete run in one worker, so don't retry individual scenarios or record partial results.
test.describe.configure(recordOutcomes ? { mode: 'serial', retries: 0 } : { mode: 'default' });
test.beforeAll(async ({ browser }) => {
  if (!recordOutcomes) expectedOutcomes = readExpectedOutcomes();
  const context = await browser.newContext({ baseURL: E2E_APP_ORIGIN });
  try {
    await serveBuilt(context);
    await signIn(await context.newPage());
    session = await context.cookies();
  } finally {
    await context.close();
  }
});

if (recordOutcomes) {
  test.afterAll(() => {
    const { status, repeatEachIndex } = test.info();
    if (status !== 'passed') return;
    const [shipped, enforced] = headerModes.map(({ outcomes }) => outcomes);
    const keys = corpusOutcomeKeys();
    for (const kind of ['documents', 'comments'] as const) {
      for (const { name, outcomes } of headerModes) {
        expect(Object.keys(outcomes[kind]), `Run the full corpus spec to record ${kind} under ${name}`).toEqual(keys[kind]);
      }
      for (const key of keys[kind]) {
        expectOutcomes(enforced[kind][key]!, shipped[kind][key], `Header modes disagree for ${key}`);
      }
    }
    if (repeatEachIndex === 0) {
      writeFileSync(outcomesFile, JSON.stringify(shipped, null, 2) + '\n');
      console.log('Wrote test/corpus/xss/expected-outcomes.json');
    }
  });
}

test('the request detector records and rejects a blocked Worker request', async ({ page }) => {
  const external = await watchExternalRequests(page);
  const context = page.context();
  const probe = 'https://xss.invalid/request-detector';
  // Use a blank page without the app CSP so the Worker request reaches the route and is aborted there.
  await context.route(`${E2E_APP_ORIGIN}/__request-detector`, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await context.route(`${E2E_APP_ORIGIN}/__request-detector.js`, (route) =>
    route.fulfill({ contentType: 'text/javascript', body: `fetch(${JSON.stringify(probe)}).then(() => postMessage(false), () => postMessage(true));` }));
  await page.goto(`${E2E_APP_ORIGIN}/__request-detector`);
  const blocked = await page.evaluate(() => new Promise<boolean>((resolve, reject) => {
    const worker = new Worker('/__request-detector.js');
    worker.onmessage = ({ data }) => {
      worker.terminate();
      resolve(data);
    };
    worker.onerror = () => reject(new Error('The request detector Worker failed to load'));
  }));
  expect(blocked).toBe(true);
  expect(external).toContain(probe);
  expect(() => expectNoExternalRequests(external)).toThrow();
});

test('the base-uri allowance is narrow (R233)', () => {
  expect(test.info().annotations.some((a) => a.type === 'allow-base-uri')).toBe(false);
  const base: Reports = {
    served: ['enforce base-uri https://xss.invalid/'],
    enforced: ['base-uri https://xss.invalid/'],
    reportOnly: [],
    console: [`Setting the document's base URI to 'https://xss.invalid/' violates the following Content Security Policy directive: "base-uri 'none'".`],
  };
  // Without the annotation a base-uri report still fails.
  expect(unexpectedReports(base, false)).toEqual(base);
  expect(unexpectedReports(base, true)).toEqual(NO_REPORTS);
  // With it, every other report is kept: report-only base-uri, other directives, and base-uri from a frame.
  const other: Reports = {
    served: ['report base-uri https://xss.invalid/', 'enforce script-src inline', 'enforce img-src https://xss.invalid/x'],
    enforced: ['frame base-uri https://xss.invalid/', 'script-src inline'],
    reportOnly: ['base-uri https://xss.invalid/', 'require-trusted-types-for script'],
    console: [`Refused to load the image 'https://xss.invalid/x' because it violates the following Content Security Policy directive: "img-src 'self'".`],
  };
  expect(unexpectedReports(other, true)).toEqual(other);
});

/** Check the live DOM even when an inert corpus value could not execute. */
async function expectNoActiveMarkup(rendered: Locator): Promise<void> {
  const forbidden = 'script, style, iframe:not([data-role="mermaid-host"] iframe), object, embed, base, meta, link, form, input, template, foreignObject, svg use, svg animate, svg set';
  await expect(rendered.locator(forbidden)).toHaveCount(0);
  const attrs = await rendered.locator('*').evaluateAll((elements) => {
    // eslint-disable-next-line no-control-regex
    const controlOrSpace = /[\u0000-\u0020]/g;
    const unsafeUrl = (value: string) => /^(javascript|vbscript|data):/i.test(value.replace(controlOrSpace, ''));
    return elements.flatMap((el) => [...el.attributes]
      .filter(({ name, value }) => /^on/i.test(name) || /^(srcdoc|formaction|ping|action|poster|background)$/.test(name)
        || (/^(href|src|xlink:href)$/.test(name) && unsafeUrl(value))
        || (name === 'srcset' && value.split(',').some(unsafeUrl)))
      .map(({ name, value }) => `${el.localName} ${name}=${value}`));
  });
  expect(attrs).toEqual([]);
}

async function dispatchPaste(target: Locator, html: string, plain: string): Promise<boolean> {
  return target.evaluate((el, { html, plain }) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/html', html);
    clipboardData.setData('text/plain', plain);
    return el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, { html, plain });
}

/** R234: put HTML and plain text on the real clipboard, as a copy from another page would. */
async function writeClipboard(page: Page, html: string, plain: string): Promise<void> {
  await page.evaluate(async ({ html, plain }) => {
    await navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob([plain], { type: 'text/plain' }),
    })]);
  }, { html, plain });
}

/**
 * Only Chromium can be granted the real clipboard here: Playwright's Firefox knows no clipboard permission at all, and its
 * WebKit only `clipboard-read`. The other browsers get a synthetic paste event carrying the same HTML and plain text.
 */
const hasRealClipboard = (browserName: string) => browserName === 'chromium';

/**
 * R234: a paste into a text field must insert exactly the plain text. With the real clipboard: a real Control+V. Without
 * it: a synthetic paste carrying the HTML must not be cancelled or insert anything (a page-sent paste has no default
 * action, so only the app's own handling could act on it), then the plain text goes in as the browser's paste would put it.
 */
async function expectPlainPaste(page: Page, field: Locator, html: string, plain: string, realClipboard: boolean): Promise<void> {
  await field.focus();
  await expect(field).toHaveValue('');
  if (realClipboard) {
    await writeClipboard(page, html, plain);
    await expect(field).toBeFocused();
    await page.keyboard.press('Control+V');
  } else {
    expect(await dispatchPaste(field, html, plain)).toBe(true);
    await expect(field).toHaveValue('');
    await expect(field).toBeFocused();
    await page.keyboard.insertText(plain);
  }
  await expect(field).toHaveValue(plain);
}

for (const mode of headerModes) {
  const { enforceTrustedTypes } = mode;
  test.describe(mode.name, () => {
    test.use({ enforceTrustedTypes });
    test.skip(({ browserName }) => enforceTrustedTypes && browserName !== 'chromium', 'Trusted Types is Chromium-only');

    test('opens each corpus document in Rendered and Source', async ({ page, openPr }) => {
      test.setTimeout(90_000);
      await openPr(1);
      for (const { path, heading, html } of XSS_DOCUMENTS) {
        await test.step(path, async () => {
          await openPr(1, path, page.getByRole('link', { name: path, exact: true }));
          const editor = documentEditor(page);
          await expect(editor.getByRole('heading', { name: heading })).toBeVisible();
          const blocks = editor.locator('[data-node="html_block"]');
          const previews = blocks.locator('[data-role="html-preview"]');
          const previewCount = await previews.count();
          console.log(`${path} (${enforceTrustedTypes ? 'enforced' : 'shipped'}): ${previewCount} previews, ${await blocks.count() - previewCount} source fallbacks`);
          if (html) {
            await expect(previews.getByText('Corpus preview', { exact: true })).toBeVisible();
            checkOutcome(mode, 'documents', path, await blockOutcomes(blocks, path));
          }
          await expectNoActiveMarkup(editor);
          if (path === 'docs/fence-languages.md') {
            // R237: every fence is drawn. One whose language (the info string's first word, any case) is mermaid becomes a
            // diagram, whose text lives in its sandbox frame; every other fence shows its marker as code.
            const fences = JSON.parse(corpusText('fence-languages.json')) as ({ info: string } | { repeat: number })[];
            const isDiagram = (entry: (typeof fences)[number]) => 'info' in entry && entry.info.trim().split(/\s/)[0]!.toLowerCase() === 'mermaid';
            await expect(editor.locator('[data-role="mermaid-host"]')).toHaveCount(fences.filter(isDiagram).length);
            for (const [i, entry] of fences.entries()) {
              if (!isDiagram(entry)) await expect(editor.getByText(`Fence marker ${i + 1}`, { exact: true })).toBeVisible();
            }
          }

          await page.getByRole('button', { name: 'Source', exact: true }).click();
          await expect(page.locator('[data-role="source-view"] .cm-content')).toBeVisible();
          await page.getByRole('button', { name: 'Rendered', exact: true }).click();
          await expect(editor.getByRole('heading', { name: heading })).toBeVisible();
          await expectNoActiveMarkup(editor);
          await checkFrameMarkers(page);
          await openPr(1, undefined, page.getByRole('link', { name: 'Back to the file list' }));
        });
      }
    });

    test('sanitizes each comment and earlier reply and handles paste and copy', async ({ page, openPr, browserName }) => {
      test.setTimeout(90_000);
      const realClipboard = hasRealClipboard(browserName);
      if (realClipboard) await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: E2E_APP_ORIGIN });
      await openPr(2, XSS_COMMENT_FILE);
      const editor = documentEditor(page);
      await expect(editor).toHaveAttribute('contenteditable', 'false');
      await expect(editor.getByText(XSS_COMMENT_TEXT, { exact: true })).toBeVisible();

      const comments = corpusComments();
      const cards = page.locator('[data-review-card]');
      await expect(cards).toHaveCount(comments.length);
      for (let i = 0; i < comments.length; i++) {
        const threadId = corpusThreadId(i);
        const card = page.locator(`[data-review-card="${threadId}"]`);
        await card.scrollIntoViewIfNeeded();
        const earlier = card.getByRole('button', { name: 'Show 1 earlier reply' });
        await earlier.click();
        const bodies = card.locator('.rmd-comment-body');
        await expect(bodies).toHaveCount(5);
        for (let j = 0; j < 5; j++) await expect(bodies.nth(j)).toContainText(`Corpus comment ${i + 1}.${j + 1}`);
        checkOutcome(mode, 'comments', threadId, await commentOutcomes(bodies, threadId));
        await expectNoActiveMarkup(card);
      }

      const html = comments.map((entry) => entry.html).join('');
      // R234: the trailing "@" opens the mention suggestions after the paste, next to a live payload that names no one.
      const plain = `Paste as plain text: ${html} @<img src=x onerror=window.__xss=1> @`;
      const before = await editor.textContent();
      // A real Control+V over a selection in the read-only document changes nothing (where the real clipboard can be
      // used; the synthetic paste below is sent in every browser).
      await editor.scrollIntoViewIfNeeded();
      await editor.evaluate((el) => document.getSelection()!.selectAllChildren(el));
      if (realClipboard) {
        await writeClipboard(page, html, plain);
        await page.keyboard.press('Control+V');
      }
      // The document is not editable and holds no focus, so the browser has nowhere to insert the paste.
      await expect(editor).toHaveAttribute('contenteditable', 'false');
      expect(await page.evaluate(() => !!document.activeElement?.closest('[contenteditable="true"], [contenteditable="plaintext-only"], textarea, input'))).toBe(false);
      await expect(editor).toHaveText(before ?? '', { useInnerText: false });
      await expectNoActiveMarkup(editor);
      await page.evaluate(() => document.getSelection()!.removeAllRanges());
      // The read-only document cannot take focus, so a real paste never reaches its handler. Send one to it directly.
      expect(await dispatchPaste(editor, html, plain)).toBe(true);
      await expect(editor).toHaveText(before ?? '', { useInnerText: false });
      await expectNoActiveMarkup(editor);

      if (enforceTrustedTypes) {
        await editor.scrollIntoViewIfNeeded();
        await editor.evaluate((el) => document.getSelection()!.selectAllChildren(el));
        await expect.poll(() => editor.evaluate((el) => {
          const clipboardData = new DataTransfer();
          el.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }));
          return clipboardData.getData('text/plain');
        })).toContain(XSS_COMMENT_TEXT);
        await page.evaluate(() => document.getSelection()!.removeAllRanges());
      }

      const card = cards.first();
      await card.getByRole('button', { name: 'Reply', exact: true }).click();
      await expectPlainPaste(page, card.getByRole('combobox', { name: 'Reply' }), html, plain, realClipboard);
      // The trailing "@" opens the suggestions (the PR author is a participant), which must hold text only.
      const suggestions = card.getByRole('listbox', { name: 'People to mention' });
      await expect(suggestions).toBeVisible();
      await expect(suggestions.getByRole('option')).not.toHaveCount(0);
      await expectNoActiveMarkup(suggestions);
      // The open reply box is the app's own form; the untrusted content is the comment bodies.
      await expectNoActiveMarkup(card.locator('.rmd-comment-body'));
      await checkFrameMarkers(page);
      await card.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.locator('.rmd-submit > button').first().click();
      const dialog = page.getByRole('dialog', { name: 'Submit review' });
      await expectPlainPaste(page, dialog.getByRole('textbox', { name: 'Summary' }), html, plain, realClipboard);
      // The dialog is the app's own form (checkboxes, buttons); the paste must stay text in the Summary, checked above.
      await checkFrameMarkers(page);
    });

    test('keeps base elements inert in their own document and comment (R233)', async ({ page, openPr }) => {
      // The only test whose content holds <base>, and so the only one allowed its base-uri reports.
      test.info().annotations.push({ type: 'allow-base-uri' });
      await openPr(1, XSS_BASE_DOCUMENT.path);
      const editor = documentEditor(page);
      await expect(editor.getByRole('heading', { name: XSS_BASE_DOCUMENT.heading })).toBeVisible();
      await expect(editor.locator('[data-role="html-preview"]').getByText('Corpus preview', { exact: true })).toBeVisible();
      const blocks = editor.locator('[data-node="html_block"]');
      checkOutcome(mode, 'documents', XSS_BASE_DOCUMENT.path, await blockOutcomes(blocks, XSS_BASE_DOCUMENT.path));
      await expectNoActiveMarkup(editor);
      await page.getByRole('button', { name: 'Source', exact: true }).click();
      await expect(page.locator('[data-role="source-view"] .cm-content')).toBeVisible();
      await page.getByRole('button', { name: 'Rendered', exact: true }).click();
      await expect(editor.getByRole('heading', { name: XSS_BASE_DOCUMENT.heading })).toBeVisible();
      await expectNoActiveMarkup(editor);
      await checkFrameMarkers(page);

      await openPr(xssBasePrNumber(), XSS_COMMENT_FILE);
      const card = page.locator(`[data-review-card="${XSS_BASE_THREAD}"]`);
      await card.scrollIntoViewIfNeeded();
      const bodies = card.locator('.rmd-comment-body');
      const count = corpusBaseComments().length;
      await expect(bodies).toHaveCount(count);
      for (let i = 0; i < count; i++) await expect(bodies.nth(i)).toContainText(`Base comment ${i + 1}`);
      checkOutcome(mode, 'comments', XSS_BASE_THREAD, await commentOutcomes(bodies, XSS_BASE_THREAD));
      await expectNoActiveMarkup(card);
      await checkFrameMarkers(page);
    });

    test('shows each PR title as isolated text', async ({ page, openPr }) => {
      for (const [i, { name, title }] of corpusTitles().entries()) {
        await test.step(name, async () => {
          await openPr(i + 3);
          const heading = page.locator('.pr h1');
          await expect(heading.locator('bdi')).toHaveJSProperty('textContent', title);
          await expect(heading.locator('*')).toHaveCount(1);
        });
      }
    });

    test('shows path labels as text and preserves the raw path in links', async ({ page, openPr }) => {
      test.setTimeout(90_000);
      const number = corpusTitles().length + 3;
      await openPr(number);
      const list = page.locator('.file-list');
      const paths = corpusPaths();
      await expect(list.locator('li')).toHaveCount(paths.length);
      for (const { path, label, openable } of paths) {
        const text = list.getByText(label, { exact: true });
        await expect(text).toBeVisible();
        const link = list.getByRole('link', { name: label, exact: true });
        if (!openable) {
          await expect(link).toHaveCount(0);
          continue;
        }
        await expect(link).toHaveAttribute('href', prHash(number, path));
        await openPr(number, path, link);
        await expect(page.locator('[data-role="open-file"] h2')).toHaveText(label);
        await expect(documentEditor(page).getByText(XSS_COMMENT_TEXT)).toBeVisible();
        await openPr(number, undefined, page.getByRole('link', { name: 'Back to the file list' }));
      }
      await expectNoActiveMarkup(list);
    });
  });
}
