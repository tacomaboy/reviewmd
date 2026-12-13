/// <reference lib="dom" />
import { expect, test as base, type Cookie, type Locator, type Page } from '@playwright/test';
import { corpusComments, corpusPaths, corpusTitles, XSS_COMMENT_FILE, XSS_COMMENT_TEXT, XSS_DOCUMENTS, XSS_REPO } from '../mock-github/xss-corpus.ts';
import { serveBuilt, signIn, watch } from './built-app';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './origins';

const GITHUB_IMAGES = new Set(['camo', 'avatars', 'raw', 'user-images'].map((host) => `https://${host}.githubusercontent.com`));
const APP_ORIGINS = new Set([E2E_APP_ORIGIN, E2E_VAULT_ORIGIN]);
const isAllowed = (url: URL) => APP_ORIGINS.has(url.origin) || url.protocol === 'data:' || url.protocol === 'blob:';
const prHash = (number: number, path?: string) => `#/${XSS_REPO.owner}/${XSS_REPO.repo}/pull/${number}${path === undefined ? '' : `?file=${encodeURIComponent(path)}`}`;
const documentEditor = (page: Page) => page.locator('[data-role="doc-body"] .ProseMirror');

type OpenPr = (number: number, path?: string, link?: Locator) => Promise<void>;

async function checkFrameMarkers(page: Page): Promise<void> {
  for (const frame of page.frames()) {
    try {
      expect(await frame.evaluate(() => {
        const w = window as unknown as { __xss?: unknown; rmdPwned?: unknown };
        return [typeof w.__xss, typeof w.rmdPwned];
      }), frame.url()).toEqual(['undefined', 'undefined']);
    } catch (error) {
      if (!frame.isDetached()) throw error;
    }
  }
}

let session: Cookie[];
const test = base.extend<{ enforceTrustedTypes: boolean; openPr: OpenPr }>({
  enforceTrustedTypes: [false, { option: true }],
  openPr: async ({ page, enforceTrustedTypes }, use) => {
    const context = page.context();
    const served = await serveBuilt(context, { enforceTrustedTypes });
    const seen = await watch(page);
    await context.addCookies(session);

    const external: string[] = [];
    const dialogs: string[] = [];
    const navigations: string[] = [];
    const popups: string[] = [];
    let expectedUrl = '';
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (!isAllowed(url) && !GITHUB_IMAGES.has(url.origin)) external.push(url.href);
    });
    // The context route also covers the first request of an unexpected popup.
    await context.route((url) => !isAllowed(url), (route) => route.abort());
    await page.route((url) => GITHUB_IMAGES.has(url.origin), (route) => route.fulfill({ status: 404 }));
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

    // R230: content holding <base> is refused by base-uri while the inert copy is parsed (Chromium gives DOMParser
    // documents the page's policy). Those enforce reports, and only those, are allowed, and only in a test that marked
    // its content with an allow-base-uri annotation. Every other report, in either mode, still fails.
    const allowBase = test.info().annotations.some((a) => a.type === 'allow-base-uri');
    const keep = (pattern: RegExp) => (line: string) => !(allowBase && pattern.test(line));
    await page.waitForTimeout(750);
    expect(served.reports.filter(keep(/^enforce base-uri /))).toEqual([]);
    expect({
      enforced: seen.enforced.filter(keep(/^base-uri /)),
      reportOnly: seen.reportOnly,
      console: seen.console.filter(keep(/^Setting the document's base URI to '[^']*' violates the following Content Security Policy directive: "base-uri 'none'"/)),
    }).toEqual({ enforced: [], reportOnly: [], console: [] });
    expect(external).toEqual([]);
    expect(dialogs).toEqual([]);
    expect(navigations).toEqual([]);
    expect(popups).toEqual([]);
    await expect(page).toHaveURL(expectedUrl);
    await checkFrameMarkers(page);
  },
});

// Keep one worker for the file so the sign-in rate limit is shared with the other specs as intended.
test.describe.configure({ mode: 'default' });
test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext({ baseURL: E2E_APP_ORIGIN });
  try {
    await serveBuilt(context);
    await signIn(await context.newPage());
    session = await context.cookies();
  } finally {
    await context.close();
  }
});

/** Check the live DOM even when an inert corpus value could not execute. */
async function expectNoActiveMarkup(rendered: Locator): Promise<void> {
  const forbidden = 'script, style, iframe:not([data-role="mermaid-host"] iframe), object, embed, base, meta, link, form, input, svg use, svg animate, svg set';
  await expect(rendered.locator(forbidden)).toHaveCount(0);
  const attrs = await rendered.locator('*').evaluateAll((elements) => {
    // eslint-disable-next-line no-control-regex
    const controlOrSpace = /[\u0000-\u0020]/g;
    return elements.flatMap((el) => [...el.attributes]
      .filter(({ name, value }) => /^on/i.test(name) || name === 'srcdoc' || name === 'formaction'
        || (/^(href|src|xlink:href)$/.test(name) && /^(javascript|vbscript|data):/i.test(value.replace(controlOrSpace, ''))))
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

async function expectPlainPaste(page: Page, field: Locator, html: string, plain: string): Promise<void> {
  await field.focus();
  expect(await dispatchPaste(field, html, plain)).toBe(true);
  await expect(field).toHaveValue('');
  // Synthetic paste has no browser default. Use native text insertion to exercise the textarea's input path.
  await page.keyboard.insertText(plain);
  await expect(field).toHaveValue(plain);
}

for (const enforceTrustedTypes of [false, true]) {
  test.describe(enforceTrustedTypes ? 'Trusted Types enforced' : 'shipped policies', () => {
    test.use({ enforceTrustedTypes });

    test('opens each corpus document in Rendered and Source', async ({ page, openPr }) => {
      test.setTimeout(90_000);
      // dompurify.md holds <base> vectors (R230).
      test.info().annotations.push({ type: 'allow-base-uri' });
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
          if (html) await expect(previews.getByText('Corpus preview', { exact: true })).toBeVisible();
          await expectNoActiveMarkup(editor);

          await page.getByRole('button', { name: 'Source', exact: true }).click();
          await expect(page.locator('[data-role="source-view"] .cm-content')).toBeVisible();
          await page.getByRole('button', { name: 'Rendered', exact: true }).click();
          await expect(editor.getByRole('heading', { name: heading })).toBeVisible();
          await checkFrameMarkers(page);
          await openPr(1, undefined, page.getByRole('link', { name: 'Back to the file list' }));
        });
      }
    });

    test('sanitizes each comment and earlier reply and handles paste and copy', async ({ page, openPr }) => {
      test.setTimeout(90_000);
      // comment-html.json holds a <base> vector (R230).
      test.info().annotations.push({ type: 'allow-base-uri' });
      await openPr(2, XSS_COMMENT_FILE);
      const editor = documentEditor(page);
      await expect(editor).toHaveAttribute('contenteditable', 'false');
      await expect(editor.getByText(XSS_COMMENT_TEXT, { exact: true })).toBeVisible();

      const comments = corpusComments();
      const cards = page.locator('[data-review-card]');
      await expect(cards).toHaveCount(comments.length);
      for (let i = 0; i < comments.length; i++) {
        const card = page.locator(`[data-review-card="PRRT_xss_${i}"]`);
        await card.scrollIntoViewIfNeeded();
        const earlier = card.getByRole('button', { name: 'Show 1 earlier reply' });
        await earlier.click();
        const bodies = card.locator('.rmd-comment-body');
        await expect(bodies).toHaveCount(5);
        for (let j = 0; j < 5; j++) await expect(bodies.nth(j)).toContainText(`Corpus comment ${i + 1}.${j + 1}`);
        await expectNoActiveMarkup(card);
      }

      const html = comments.map((entry) => entry.html).join('');
      const plain = `Paste as plain text: ${html}`;
      const before = await editor.textContent();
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
      await expectPlainPaste(page, card.getByRole('combobox', { name: 'Reply' }), html, plain);
      await card.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.locator('.rmd-submit > button').first().click();
      await expectPlainPaste(page, page.getByRole('dialog', { name: 'Submit review' }).getByRole('textbox', { name: 'Summary' }), html, plain);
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
