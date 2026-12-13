/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// Task 25, Step 1: the whole M1 flow in both sign-in modes (R240). Sign in with GitHub runs on the built app under its
// production CSP. Your own key runs on the dev server: a page Playwright fulfills has no network address, so Chromium's
// local network checks refuse its frame of the vault on localhost (ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS).
// Part A1 owns steps 1–5 and 8 (sign out, R245). Part A2 adds theme, axe, highlight contrast and keyboard (R241–R244) at
// the marked place in `flow()`, before sign-out.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { decodeResponse } from '../../shared/gateway/decode.ts';
import { RMD_listThreads } from '../../shared/gateway/queries.ts';
import type { OpName, OpRequest, OpResult, PrRef } from '../../shared/gateway/types.ts';
import { MOCK_GITHUB_ORIGIN } from '../mock-github/app.ts';
import {
  M1_EXTERNAL_IMAGE, M1_GUIDE, M1_IMAGE, M1_OUTSIDE_PHRASE, M1_PATCHED_PHRASE, M1_PR, M1_SPEC, M1_THREAD,
} from '../mock-github/fixtures.ts';
import type { MockGitHub, RecordedRequest } from '../mock-github/handlers.ts';
import { expectNoReports, serveBuilt, signIn, watch, type Seen, type Served } from './built-app';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './origins';
import { OWN_KEY, signInWithOwnKey } from './own-key';

const GATEWAY_URL = `${E2E_APP_ORIGIN}/api/gh/op`;
const GATEWAY_HEADERS = { Origin: E2E_APP_ORIGIN, 'X-ReviewMD': '1' };
const LIST_HASH = new RegExp(`#/${M1_PR.owner}/${M1_PR.repo}/pull/${M1_PR.number}$`);
const SPEC_HASH = new RegExp(`#/${M1_PR.owner}/${M1_PR.repo}/pull/${M1_PR.number}\\?file=${encodeURIComponent(M1_SPEC).replace(/\./g, '\\.')}$`);
const THREAD_CARD = `[data-review-card="${M1_THREAD}"]`;
const DIAGRAM = '[data-node="mermaid"]';
const BLOB = /^blob:[^\s,]+$/;
const MUTATIONS: readonly OpName[] = ['createPendingReview', 'addDraftThread', 'replyToThread', 'resolveThread', 'unresolveThread', 'submitReview', 'discardReview'];

/** One thread as the mock holds it, in either mode. */
type MockThread = {
  id: string; path: string; subjectType: 'LINE' | 'FILE'; line: number | null; isResolved: boolean;
  comments: { body: string; state: 'PENDING' | 'SUBMITTED' }[];
};

/** What differs between the two sign-in modes. Everything else in the flow is shared. */
type Mode = {
  title: string;
  /** How the PR link is pasted: the full address in one mode and the short form in the other, so both are covered. */
  link: string;
  /** Whether the app pages come from the built bundle under the production CSP (serveBuilt). */
  built: boolean;
  signIn(context: BrowserContext): Promise<{ page: Page; seen: Seen }>;
  /** Puts the mock back to the fixture's state for this PR where it is shared across runs. */
  reset(page: Page): Promise<void>;
  /** Where the mock's request log stands now. */
  mark(page: Page): Promise<number>;
  /** Successful mutations the mock answered since `mark`, by name. */
  mutations(page: Page, since: number): Promise<OpName[]>;
  /** Shared mock (mode 2): other specs write to it too, so counts are lower bounds; mode 1 has its own mock, so they are exact. */
  exactCounts: boolean;
  threads(page: Page): Promise<MockThread[]>;
  signOut(context: BrowserContext, page: Page): Promise<void>;
  /** Why this mode cannot run in WebKit: `fixme` for a product gap, `skip` for a test-harness limit. */
  webkit: { kind: 'fixme' | 'skip'; reason: string };
};

async function api<N extends OpName>(page: Page, op: N, pr: PrRef, vars: OpRequest<N>['vars']): Promise<OpResult<N>> {
  const response = await page.request.post(GATEWAY_URL, { headers: GATEWAY_HEADERS, data: { op, pr, vars } });
  if (!response.ok()) throw new Error(`The gateway answered ${op} with ${response.status()}: ${await response.text()}`);
  // A stream op's answer is GitHub's own JSON, passed through unread by the Worker (X-RMD-Raw); the app decodes it the same way.
  if (response.headers()['x-rmd-raw'] === '1') {
    return decodeResponse(op, { status: 200, headers: new Headers(response.headers()), body: await response.json() }, { pr, vars, now: Date.now() });
  }
  return await response.json() as OpResult<N>;
}

function ownKeyMode(): Mode {
  let mock: MockGitHub | null = null;
  const theMock = () => {
    if (!mock) throw new Error('Not signed in with your own key yet');
    return mock;
  };
  return {
    title: 'your own key',
    webkit: { kind: 'fixme', reason: "\"Your own key\" in WebKit: the vault frame's IndexedDB and BroadcastChannel are partitioned by the top-level origin, so it never sees the saved key (Task 25 R252)" },
    built: false,
    link: `https://github.com/${M1_PR.owner}/${M1_PR.repo}/pull/${M1_PR.number}/files`,
    async signIn(context) {
      const watched: { seen?: Seen } = {};
      const signedIn = await signInWithOwnKey(context, { owner: M1_PR.owner, prepare: async (app) => { watched.seen = await watch(app); } });
      mock = signedIn.mock;
      if (!watched.seen) throw new Error('The page watcher was not installed');
      return { page: signedIn.app, seen: watched.seen };
    },
    async reset() { /* a fresh in-process mock per run */ },
    async mark() { return theMock().requests.length; },
    async mutations(_page, since) {
      return theMock().requests.slice(since)
        .filter((r) => r.status === 200 && r.op !== null && (MUTATIONS as readonly string[]).includes(r.op))
        .map((r) => r.op as OpName);
    },
    exactCounts: true,
    async threads() {
      // The mock itself, asked the way the vault asks it (the stored query text, the key as the token).
      const res = await theMock().handle(new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: { authorization: `token ${OWN_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query: RMD_listThreads, variables: { ...M1_PR, after: null } }),
      }));
      type Node = Omit<MockThread, 'comments'> & { comments: { nodes: MockThread['comments'] } };
      const body = await res.json() as { data: { repository: { pullRequest: { reviewThreads: { nodes: Node[] } } } } };
      return body.data.repository.pullRequest.reviewThreads.nodes.map((t) => ({
        id: t.id, path: t.path, subjectType: t.subjectType, line: t.line, isResolved: t.isResolved,
        comments: t.comments.nodes.map(({ body, state }) => ({ body, state })),
      }));
    },
    async signOut(context, page) {
      // The app opens the Keys window from the click, since only the Keys window can erase saved keys.
      const popup = context.waitForEvent('page');
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      const keys = await popup;
      expect(new URL(keys.url()).origin).toBe(E2E_VAULT_ORIGIN);
      // R245: the keys are not erased silently; the page says how to erase them.
      await expect(page.getByRole('alert')).toHaveText('To erase the keys saved on this device, confirm Sign out in the Keys window.');
      await expect(page.getByRole('button', { name: 'Your own key' })).toBeVisible();
      await keys.close();
    },
  };
}

function githubMode(): Mode {
  const requestLog = async (page: Page) => await (await page.request.get(`${MOCK_GITHUB_ORIGIN}/__requests`)).json() as RecordedRequest[];
  return {
    title: 'Sign in with GitHub',
    webkit: { kind: 'skip', reason: 'WebKit sends no Secure cookies over http://localhost (Task 25 R253)' },
    built: true,
    link: `${M1_PR.owner}/${M1_PR.repo}#${M1_PR.number}`,
    async signIn(context) {
      const page = await context.newPage();
      const seen = await watch(page);
      await signIn(page); // also checks the reloaded page carries the production policy
      return { page, seen };
    },
    async reset(page) {
      // The shared mock outlives a failed run: leave no pending review, and the thread open, before the flow starts.
      const pending = await api(page, 'getPendingReview', M1_PR, {});
      if (!pending.ok) throw new Error('Could not read the pending review');
      if (pending.data) expect(await api(page, 'discardReview', M1_PR, { reviewId: pending.data.reviewId })).toMatchObject({ ok: true });
      expect(await api(page, 'unresolveThread', M1_PR, { threadId: M1_THREAD })).toMatchObject({ ok: true });
    },
    async mark(page) { return (await requestLog(page)).length; },
    async mutations(page, since) {
      return (await requestLog(page)).slice(since)
        .filter((r) => r.status === 200 && r.op !== null && (MUTATIONS as readonly string[]).includes(r.op))
        .map((r) => r.op as OpName);
    },
    exactCounts: false,
    async threads(page) {
      const threads: MockThread[] = [];
      let after: string | null = null;
      do {
        const r: OpResult<'listThreads'> = await api(page, 'listThreads', M1_PR, { after });
        if (!r.ok) throw new Error(`Could not list the threads: ${JSON.stringify(r.error)}`);
        for (const t of r.data.threads) {
          threads.push({
            id: t.id, path: t.path, subjectType: t.subjectType, line: t.line, isResolved: t.isResolved,
            comments: t.comments.map(({ body, state }) => ({ body, state })),
          });
        }
        after = r.data.hasNextPage ? r.data.endCursor : null;
      } while (after !== null);
      return threads;
    },
    async signOut(context, page) {
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
      await expect(page.locator('[data-role="who"]')).toHaveCount(0);
      // R245: both session cookies are gone, and the Worker no longer knows this browser.
      expect((await context.cookies()).map((c) => c.name).filter((name) => name === '__Host-rmd_s' || name === '__Host-rmd_r')).toEqual([]);
      expect((await page.request.get(`${E2E_APP_ORIGIN}/api/session`, { headers: GATEWAY_HEADERS })).status()).toBe(401);
    },
  };
}

/** Selects `phrase` in the rendered document and opens the comment panel on it (as comment.spec.ts does). */
async function openComment(page: Page, phrase: string): Promise<Locator> {
  await expect(page.locator('[data-role="doc-body"]').getByText(phrase)).toBeVisible();
  // After a comment, focus returns to the Comment button, which keeps the selection that offered it (DocumentComments
  // readTarget). A person's next drag moves focus off it first; do the same before selecting programmatically.
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await page.evaluate((text) => {
    const body = document.querySelector('[data-role="doc-body"]')!;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const start = node.textContent?.indexOf(text) ?? -1;
      if (start < 0) continue;
      document.getSelection()!.setBaseAndExtent(node, start, node, start + text.length);
      return;
    }
    throw new Error(`Could not select "${text}" in the document`);
  }, phrase);
  await page.locator('.rmd-comment-choice').and(page.getByRole('button', { name: 'Comment', exact: true })).click();
  const panel = page.locator('.rmd-comment-panel');
  await expect(panel.getByRole('combobox', { name: 'Comment' })).toBeFocused();
  return panel;
}

function countOps(ops: OpName[]): Partial<Record<OpName, number>> {
  const counts: Partial<Record<OpName, number>> = {};
  for (const op of ops) counts[op] = (counts[op] ?? 0) + 1;
  return counts;
}

/** R241: axe on the whole page. Only the sandboxed Mermaid frames are left out: they are opaque-origin, so axe cannot enter them (the host's label is still checked). */
async function expectNoSeriousAxe(page: Page, state: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .exclude('[data-role="mermaid-host"] iframe')
    .analyze();
  const serious = results.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id} (${v.impact ?? 'unknown'}): ${v.nodes.map((n) => JSON.stringify(n.target)).join(', ')}`);
  expect(serious, `axe, ${state}`).toEqual([]);
}

/**
 * R242, run in the page on the document body. Colors come from computed styles; a translucent background is composited
 * over whatever is behind it, up to the first opaque ancestor (white if none is). Text on a highlight needs 4.5:1;
 * earmarks, the active highlight's underline and the active card's outline need 3:1 against what is next to them.
 */
function measureContrast(body: Element): { highlights: number; earmarks: number; outlines: number; failures: string[] } {
  type Rgba = [number, number, number, number];
  const parse = (css: string): Rgba => {
    const m = /rgba?\(([^)]*)\)/.exec(css);
    if (!m) throw new Error(`Unreadable color: ${css}`);
    const p = m[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
    return [p[0]!, p[1]!, p[2]!, p[3] ?? 1];
  };
  const over = (top: Rgba, under: Rgba): Rgba => {
    const a = top[3];
    return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1];
  };
  /** What is painted behind `el`'s content, its own background included. */
  const backdrop = (el: Element | null): Rgba => {
    const layers: Rgba[] = [];
    for (let at = el; at; at = at.parentElement) {
      const c = parse(getComputedStyle(at).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    let color: Rgba = [255, 255, 255, 1];
    for (const layer of layers.reverse()) color = over(layer, color);
    return color;
  };
  const luminance = ([r, g, b]: Rgba) => {
    const ch = (v: number) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  };
  const ratio = (a: Rgba, b: Rgba) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };
  const failures: string[] = [];
  const check = (what: string, fg: Rgba, bg: Rgba, min: number) => {
    const r = ratio(fg, bg);
    if (r < min) failures.push(`${what}: ${r.toFixed(2)}:1 (needs ${min}:1)`);
  };

  // Text on each highlight: the highlight itself and every element inside it that holds text.
  const highlights = [...body.querySelectorAll('.rmd-hl')];
  for (const hl of highlights) {
    const holders = [hl, ...hl.querySelectorAll('*')].filter((el) => [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()));
    for (const el of holders) {
      const fg = over(parse(getComputedStyle(el).color), backdrop(el));
      check(`text on the highlight of ${hl.getAttribute('data-thread') ?? '?'} ("${(el.textContent ?? '').trim().slice(0, 30)}")`, fg, backdrop(el), 4.5);
    }
  }
  // Earmarks against the page behind them.
  const earmarks = [...body.querySelectorAll('.rmd-earmark')];
  for (const mark of earmarks) {
    check(`earmark ${mark.className}`, over(parse(getComputedStyle(mark).color), backdrop(mark.parentElement)), backdrop(mark.parentElement), 3);
  }
  // The active highlight's underline (an inset box-shadow) against the highlight, and the active card's outline against the margin.
  let outlines = 0;
  for (const hl of body.querySelectorAll('.rmd-hl-active')) {
    const shadow = getComputedStyle(hl).boxShadow;
    if (shadow === 'none') continue;
    outlines++;
    check(`active highlight underline (${shadow})`, over(parse(shadow), backdrop(hl)), backdrop(hl), 3);
  }
  for (const card of document.querySelectorAll('.rmd-thread:has([aria-current="true"])')) {
    outlines++;
    check(`active card outline ${card.getAttribute('data-review-card') ?? ''}`, over(parse(getComputedStyle(card).borderTopColor), backdrop(card.parentElement)), backdrop(card.parentElement), 3);
  }
  return { highlights: new Set(highlights.map((h) => h.getAttribute('data-thread'))).size, earmarks: earmarks.length, outlines, failures };
}

/** One step of the keyboard walk. `id` is 0 when the document itself has focus. */
type Focused = { id: number; tag: string; role: string | null; name: string; visible: boolean };

/** Runs in the page: describes the focused element, giving it a stable number (kept in a WeakMap, so the DOM is untouched). */
function describeFocus(): Focused {
  const w = window as unknown as { __rmdFocusIds: WeakMap<Element, number>; __rmdNextId?: number };
  const el = document.activeElement;
  if (el === null || el === document.body || el === document.documentElement) return { id: 0, tag: 'body', role: null, name: '', visible: true };
  let id = w.__rmdFocusIds.get(el);
  if (id === undefined) {
    id = (w.__rmdNextId ?? 0) + 1;
    w.__rmdNextId = id;
    w.__rmdFocusIds.set(el, id);
  }
  const rect = el.getBoundingClientRect();
  const visible = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && rect.width > 0 && rect.height > 0;
  const name = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
  return { id, tag: el.tagName.toLowerCase(), role: el.getAttribute('role'), name, visible };
}

/** Runs in the page after the walk: the visible, enabled controls in the header and main that Tab never focused. */
function unreachedControls(): string[] {
  const reached = (window as unknown as { __rmdFocusIds: WeakMap<Element, number> }).__rmdFocusIds;
  const controls = 'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';
  const missed: string[] = [];
  for (const el of document.querySelectorAll('header.app-header, main')) {
    for (const c of el.querySelectorAll<HTMLElement>(controls)) {
      // Roving focus: options and menu items are reached with the arrow keys inside their list or menu, not with Tab.
      if (c.closest('[role="option"], [role="menuitem"]')) continue;
      // The Mermaid frames are sandboxed, inert and out of the tab order (tabindex -1), so nothing inside them is a page control.
      if (c.closest('[data-role="mermaid-host"]')) continue;
      // A summary counts only as its details' first summary; others are not interactive.
      if (c.tagName === 'SUMMARY' && c.parentElement?.querySelector(':scope > summary') !== c) continue;
      // In a radio group only the checked radio (or the first, when none is) is in the tab order; the arrows move within it.
      if (c instanceof HTMLInputElement && c.type === 'radio' && c.name !== '') {
        const group = [...document.querySelectorAll<HTMLInputElement>(`input[type="radio"][name="${CSS.escape(c.name)}"]`)];
        const stop = group.find((r) => r.checked) ?? group[0];
        if (stop !== c) continue;
      }
      if (c.matches(':disabled') || c.closest('[inert]')) continue;
      const rect = c.getBoundingClientRect();
      if (!c.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || rect.width === 0 || rect.height === 0) continue;
      if (reached.has(c)) continue;
      const name = (c.getAttribute('aria-label') ?? c.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
      missed.push(`${c.tagName.toLowerCase()}${c.getAttribute('role') ? `[role=${c.getAttribute('role')}]` : ''} "${name}"`);
    }
  }
  return missed;
}

function flow(makeMode: () => Mode): void {
  const mode = makeMode();
  test.describe(mode.title, () => {
    test.describe.configure({ mode: 'serial' });
    // The steps share one signed-in page, so a mode that cannot sign in here skips every step, not just the first.
    if (mode.webkit.kind === 'fixme') test.fixme(({ browserName }) => browserName === 'webkit', mode.webkit.reason);
    else test.skip(({ browserName }) => browserName === 'webkit', mode.webkit.reason);

    // Unique per run (a retry starts a new worker, so a new tag), so nothing matches comments a failed run left behind.
    const tag = `${mode.link.startsWith('https:') ? 'key' : 'gh'}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const inside = `Inside the change ${tag}`;
    const outside = `Outside the change ${tag}`;
    const reply = `Reply ${tag}`;

    let context: BrowserContext;
    let page: Page;
    let served: Served | null = null;
    let seen: Seen;
    let since = 0;

    const nothingBlocked = async () => {
      if (served) await expectNoReports(page, served);
      expect(seen.enforced).toEqual([]);
      expect(seen.reportOnly).toEqual([]);
      expect(seen.console).toEqual([]);
    };
    const expectMutations = async (expected: Partial<Record<OpName, number>>) => {
      await expect.poll(async () => {
        const counts = countOps(await mode.mutations(page, since));
        return Object.entries(expected).every(([op, n]) => {
          const got = counts[op as OpName] ?? 0;
          return mode.exactCounts ? got === n : got >= n!;
        }) ? 'ok' : JSON.stringify(counts);
      }).toBe('ok');
    };
    const docBody = () => page.locator('[data-role="doc-body"]');

    test.beforeAll(async ({ browser }) => {
      context = await browser.newContext({ baseURL: E2E_APP_ORIGIN, colorScheme: 'light' });
      if (mode.built) served = await serveBuilt(context);
    });

    test.afterAll(async () => { await context?.close(); });

    test('1. sign in and paste the pull request link', async () => {
      ({ page, seen } = await mode.signIn(context));
      await mode.reset(page);
      since = await mode.mark(page);

      await page.getByLabel('Paste a pull request link').fill(mode.link);
      await page.getByRole('button', { name: 'Open' }).click();
      await expect(page).toHaveURL(LIST_HASH);
      await expect(page.getByRole('heading', { level: 1 })).toContainText('Describe the review flow');
      const row = (path: string) => page.locator('li', { hasText: path });
      await expect(row(M1_GUIDE)).toContainText('No comments');
      await expect(row(M1_SPEC)).toContainText('1 comment');
      await expect(row(M1_IMAGE)).toContainText('not shown in Review-MD');
      await expect(row('src/app.ts')).toContainText('not shown in Review-MD');
      await expect(page.locator('[data-role="state-banner"]')).toHaveCount(0);
    });

    test('2. switch files and read spec.md with its diagram and images', async () => {
      await page.locator('li', { hasText: M1_GUIDE }).getByRole('link').click();
      await expect(page.locator('[data-role="open-file"] h2')).toHaveText(M1_GUIDE);
      await expect(docBody().getByText('Open each file before you approve.')).toBeVisible({ timeout: 30_000 });

      await page.getByRole('link', { name: 'Back to the file list' }).click();
      await page.locator('li', { hasText: M1_SPEC }).getByRole('link').click();
      await expect(page).toHaveURL(SPEC_HASH);
      await expect(page.locator('[data-role="open-file"] h2')).toHaveText(M1_SPEC);
      await expect(docBody().getByText('Reviewers sign off at the end.')).toBeVisible({ timeout: 30_000 });

      // The diagram is drawn in its sandboxed frame, not shown as its source.
      const diagram = docBody().locator(DIAGRAM);
      await expect(diagram).toHaveCount(1);
      await diagram.scrollIntoViewIfNeeded();
      await expect(diagram.frameLocator('iframe').locator('svg')).toBeVisible({ timeout: 15_000 });
      await expect(diagram.getByText('Drawing the diagram…')).toHaveCount(0);
      await expect(diagram.locator('pre code')).toHaveCount(0);

      // The repository image loads from its blob (the mock's 1x1 PNG).
      const image = docBody().locator('img[alt="Flow chart"]');
      await image.scrollIntoViewIfNeeded();
      await expect(image).toHaveAttribute('src', BLOB);
      await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.complete ? [el.naturalWidth, el.naturalHeight] : null)).toEqual([1, 1]);
      // GitHub's image proxy has no address for the external image (the mock maps only one), so it is a placeholder link.
      const external = docBody().locator('[data-node="image"]', { hasText: 'Image not shown: Outside picture' });
      await expect(external).toHaveAttribute('href', M1_EXTERNAL_IMAGE);
      await expect(external).toHaveAttribute('rel', 'noopener noreferrer nofollow');
      await expect(external.locator('img')).toHaveCount(0);

      // The open thread is in the margin.
      await expect(page.locator(THREAD_CARD)).toContainText('Should the sign-off name a person?');
      await nothingBlocked();
    });

    test('3. comment inside and outside the changed lines, reply, and @mention', async () => {
      // Inside the lines this PR changed: a line draft.
      let panel = await openComment(page, M1_PATCHED_PHRASE);
      await panel.getByRole('combobox').fill(inside);
      await panel.getByRole('button', { name: 'Add to review', exact: true }).click();
      const insideCard = page.locator('[data-review-card]', { hasText: inside });
      await expect(insideCard.getByText('Draft', { exact: true })).toBeVisible();

      // Outside them: a file draft that quotes the selection.
      panel = await openComment(page, M1_OUTSIDE_PHRASE);
      await panel.getByRole('combobox').fill(outside);
      await panel.getByRole('button', { name: 'Add to review', exact: true }).click();
      const outsideCard = page.locator('[data-review-card]', { hasText: outside });
      await expect(outsideCard.getByText('Draft', { exact: true })).toBeVisible();

      // A reply on the open thread, with an @mention picked from the suggestions.
      const card = page.locator(THREAD_CARD);
      await card.getByRole('button', { name: 'Reply', exact: true }).click();
      const composer = card.locator('.rmd-composer');
      await expect(composer.getByText('Your reply will be sent with your review', { exact: true })).toBeVisible();
      const field = composer.getByRole('combobox', { name: 'Reply' });
      await field.fill(`${reply} @review`);
      const suggestion = composer.getByRole('listbox').getByRole('option', { name: '@reviewer-a', exact: true });
      await expect(suggestion).toBeVisible();
      await field.press('Enter');
      await expect(field).toHaveValue(`${reply} @reviewer-a `);
      await composer.getByRole('button', { name: 'Reply', exact: true }).click();
      await expect(card.locator('.rmd-thread-reply')).toContainText(`${reply} @reviewer-a`);

      // The mock received all three, as drafts of one pending review.
      await expectMutations({ createPendingReview: 1, addDraftThread: 2, replyToThread: 1 });
      const threads = await mode.threads(page);
      const withBody = (text: string) => threads.find((t) => t.comments.some((c) => c.body.includes(text)));
      const line = withBody(inside);
      expect(line).toMatchObject({ path: M1_SPEC, subjectType: 'LINE', line: 5 });
      expect(line!.comments.every((c) => c.state === 'PENDING')).toBe(true);
      const file = withBody(outside);
      expect(file).toMatchObject({ path: M1_SPEC, subjectType: 'FILE', line: null });
      expect(file!.comments[0]!.body.startsWith(`> ${M1_OUTSIDE_PHRASE}\n\n`), 'the file comment starts with the selected quote').toBe(true);
      const replied = threads.find((t) => t.id === M1_THREAD);
      expect(replied?.comments.find((c) => c.body.includes(reply))).toMatchObject({ state: 'PENDING' });
      expect(replied?.comments.find((c) => c.body.includes(reply))?.body).toContain('@reviewer-a');
    });

    test('4. resolve and unresolve, and toggle Show resolved', async () => {
      const card = page.locator(THREAD_CARD);
      const showResolved = page.getByLabel('Show resolved');
      await showResolved.check();

      await card.getByRole('button', { name: 'Resolve', exact: true }).click();
      const unresolve = card.getByRole('button', { name: 'Unresolve', exact: true });
      await expect(unresolve).toBeVisible();
      await expect(unresolve).toBeFocused();
      await unresolve.click();
      const resolve = card.getByRole('button', { name: 'Resolve', exact: true });
      await expect(resolve).toBeVisible();

      // With Show resolved off, a resolved thread leaves the margin; turning it back on restores it.
      await showResolved.uncheck();
      await resolve.click();
      await expect(card).toHaveCount(0);
      await showResolved.check();
      await card.getByRole('button', { name: 'Unresolve', exact: true }).click();
      await expect(card.getByRole('button', { name: 'Resolve', exact: true })).toBeVisible();

      await expectMutations({ resolveThread: 2, unresolveThread: 2 });
      expect((await mode.threads(page)).find((t) => t.id === M1_THREAD)?.isResolved).toBe(false);
    });

    test('5. Approve with the acknowledgement for files not reviewed here', async () => {
      const opener = page.locator('.rmd-submit > button').first();
      const panel = page.getByRole('dialog', { name: 'Submit review' });
      // Two drafts and the reply.
      await expect(opener).toHaveText('Submit review (3)');
      await opener.click();
      await expect(panel.getByRole('textbox', { name: 'Summary' })).toBeFocused();
      await panel.getByRole('radio', { name: 'Approve' }).check();

      // Both Markdown files were opened; the image and the source file were not reviewed here.
      const ack = panel.getByRole('checkbox', { name: 'Approving also approves 2 files you have not reviewed here.' });
      await expect(ack).toBeVisible();
      await expect(panel.getByText(M1_IMAGE, { exact: true })).toBeVisible();
      await expect(panel.getByText('src/app.ts', { exact: true })).toBeVisible();
      await expect(panel.getByText(M1_GUIDE, { exact: true })).toHaveCount(0);
      await expect(panel.getByText(M1_SPEC, { exact: true })).toHaveCount(0);
      const submit = panel.getByRole('button', { name: 'Submit review', exact: true });
      await expect(panel.getByText('Tick the box to approve the files you have not reviewed here.', { exact: true })).toBeVisible();
      await expect(submit).toBeDisabled();

      await ack.check();
      await expect(submit).toBeEnabled();
      await submit.click();
      await expect(page.getByRole('status').filter({ hasText: /^Your / })).toHaveText('Your review was submitted.');
      await expect(panel).toHaveCount(0);
      await expect(opener).toBeFocused();
      await expect(opener).toHaveText('Submit review');

      // The mock submitted the review: nothing is pending, and the drafts and the reply are now submitted comments.
      await expectMutations({ submitReview: 1 });
      const threads = await mode.threads(page);
      for (const text of [inside, outside, reply]) {
        const comment = threads.flatMap((t) => t.comments).find((c) => c.body.includes(text));
        expect(comment?.state, text).toBe('SUBMITTED');
      }
      // A fresh load shows them as posted comments, not drafts.
      await page.reload();
      await expect(docBody().getByText('Reviewers sign off at the end.')).toBeVisible({ timeout: 30_000 });
      for (const text of [inside, outside]) {
        const card = page.locator('[data-review-card]', { hasText: text });
        await expect(card).toBeVisible();
        await expect(card.getByText('Draft', { exact: true })).toHaveCount(0);
      }
      await expect(page.locator(THREAD_CARD)).toContainText(`${reply} @reviewer-a`);
      await expect(opener).toHaveText('Submit review');
      await nothingBlocked();
    });

    // Part A2. The accessibility checks (step 7) run before the theme step (6) so that a failure in one does not hide the
    // other's result in this serial suite; both still run before sign-out. State here: signed in, spec.md open after a
    // reload, the review submitted (the two drafts and the reply are now posted comments), nothing pending.
    const pickTheme = async (value: 'light' | 'dark' | 'system') => {
      await page.getByLabel('Theme').selectOption(value);
    };
    const expectShown = async (theme: 'light' | 'dark') => {
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('body')).toHaveCSS('background-color', theme === 'dark' ? 'rgb(13, 17, 23)' : 'rgb(255, 255, 255)');
    };

    test('7a. axe finds no serious or critical problem, in light and dark (R241)', async () => {
      const card = page.locator(THREAD_CARD);
      const opener = page.locator('.rmd-submit > button').first();
      const dialog = page.getByRole('dialog', { name: 'Submit review' });
      for (const theme of ['light', 'dark'] as const) {
        await pickTheme(theme);
        await expectShown(theme);

        // The PR page with spec.md and its margin.
        await expect(card).toBeVisible();
        await expectNoSeriousAxe(page, `${theme}: the PR page with ${M1_SPEC} and its margin`);

        // A thread card with its reply box open, then Cancel.
        await card.getByRole('button', { name: 'Reply', exact: true }).click();
        const composer = card.locator('.rmd-composer');
        await expect(composer.getByRole('combobox', { name: 'Reply' })).toBeVisible();
        await expectNoSeriousAxe(page, `${theme}: a thread card with its reply box open`);
        await composer.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(composer).toHaveCount(0);

        // The Submit review dialog open, then closed with Escape without submitting.
        await opener.click();
        await expect(dialog.getByRole('textbox', { name: 'Summary' })).toBeFocused();
        await expectNoSeriousAxe(page, `${theme}: the Submit review dialog open`);
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
      }
      await expectMutations({ submitReview: 1 }); // still only step 5's: nothing was submitted here
    });

    test('7b. highlights, earmarks and outlines have enough contrast in both themes (R242)', async () => {
      // An active thread draws the underline on its highlight and the outline on its card.
      const header = page.locator(THREAD_CARD).locator('.rmd-thread-header');
      await header.click();
      await expect(header).toHaveAttribute('aria-current', 'true');
      for (const theme of ['light', 'dark'] as const) {
        await pickTheme(theme);
        await expectShown(theme);
        await expect(docBody().locator('.rmd-hl-active').first()).toBeVisible();
        const found = await docBody().evaluate(measureContrast);
        // The open thread's line, the posted line comment's line, and the file comment's quote.
        expect(found.highlights, `${theme}: highlights measured`).toBeGreaterThanOrEqual(2);
        expect(found.earmarks, `${theme}: earmarks measured`).toBeGreaterThanOrEqual(1);
        expect(found.outlines, `${theme}: outlines measured`).toBeGreaterThanOrEqual(2);
        expect(found.failures, `${theme}: contrast below the minimum`).toEqual([]);
      }
    });

    test('7c. every control is reached by Tab, focus stays visible, and Shift+Tab goes back (R243)', async () => {
      await pickTheme('light');
      await expect(docBody().getByText('Reviewers sign off at the end.')).toBeVisible();
      // From the top: nothing focused, and the sequential focus starting point moved to the header by a click on its
      // padding (a blur alone keeps the old starting point in Chromium).
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        window.scrollTo(0, 0);
        (window as unknown as { __rmdFocusIds: WeakMap<Element, number> }).__rmdFocusIds = new WeakMap();
      });
      await page.mouse.click(1, 1);
      await expect.poll(() => page.evaluate(() => document.activeElement === document.body)).toBe(true);

      const walk: Focused[] = [];
      const seenIds = new Set<number>();
      for (let i = 0; i < 400; i++) {
        await page.keyboard.press('Tab');
        const now = await page.evaluate(describeFocus);
        walk.push(now);
        if (now.id === 0) continue; // the document itself, between the end and the start of the cycle
        if (seenIds.has(now.id)) break;
        seenIds.add(now.id);
      }
      const last = walk[walk.length - 1]!;
      expect(last.id !== 0 && walk.slice(0, -1).some((f) => f.id === last.id), 'focus cycled within 400 presses').toBe(true);
      expect(walk.filter((f) => f.id !== 0 && !f.visible), 'focus on an invisible element').toEqual([]);

      // Every visible, enabled control in the header and main was reached.
      expect(await page.evaluate(unreachedControls), 'controls Tab never reached').toEqual([]);

      // Shift+Tab moves back to the element before.
      let before = await page.evaluate(describeFocus);
      for (let i = 0; i < 3 && before.id === 0; i++) {
        await page.keyboard.press('Tab');
        before = await page.evaluate(describeFocus);
      }
      let after = before;
      for (let i = 0; i < 3 && (after.id === 0 || after.id === before.id); i++) {
        await page.keyboard.press('Tab');
        after = await page.evaluate(describeFocus);
      }
      expect(after.id, 'Tab moved on').not.toBe(before.id);
      await page.keyboard.press('Shift+Tab');
      const back = await page.evaluate(describeFocus);
      expect(back, 'Shift+Tab returned to the previous element').toMatchObject({ id: before.id });
    });

    test('6. theme: light, dark, then match my device, with the diagram drawn again each time (R244)', async () => {
      const diagram = docBody().locator(DIAGRAM);
      const host = diagram.locator('[data-role="mermaid-host"]');
      const drawnIn = async (theme: 'light' | 'dark') => {
        await diagram.scrollIntoViewIfNeeded();
        // `data-drawn-theme` is set on the host only when a draw in that theme finishes (src/mermaid/frame-manager.ts).
        await expect(host, `the diagram is drawn again in ${theme}`).toHaveAttribute('data-drawn-theme', theme, { timeout: 15_000 });
        await expect(host.locator('iframe')).toHaveCount(1);
        await expect(diagram.frameLocator('iframe').locator('svg')).toBeVisible({ timeout: 15_000 });
        await expect(diagram.locator('[data-role="mermaid-fallback"]')).toHaveCount(0);
      };

      await pickTheme('light');
      await expectShown('light');
      await drawnIn('light');

      await pickTheme('dark');
      await expectShown('dark');
      await drawnIn('dark');

      await pickTheme('system');
      await page.emulateMedia({ colorScheme: 'dark' });
      await expectShown('dark');
      await drawnIn('dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await expectShown('light');
      await drawnIn('light');
      await expect(page.getByLabel('Theme')).toHaveValue('system');
    });

    test('8. sign out clears local data', async () => {
      const recent = () => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('rmd:recent:')).map((k) => localStorage.getItem(k) ?? ''));
      // The PR was remembered, so clearing it is something to check.
      expect((await recent()).some((v) => v.includes(`"repo":"${M1_PR.repo}"`))).toBe(true);

      await mode.signOut(context, page);

      // §8.4 and R245. Recent PRs, preferences and the sign-in mode are the user's; only the device theme may stay.
      const stored = await page.evaluate(async () => ({
        local: Object.keys(localStorage).sort(),
        session: Object.keys(sessionStorage).sort(),
        // Nothing writes unsaved edits in M1, so app-origin IndexedDB holds no database at all.
        databases: (await indexedDB.databases()).map((d) => d.name ?? '').sort(),
      }));
      expect(stored.local.filter((k) => k !== 'rmd:theme')).toEqual([]);
      expect(stored.session).toEqual([]);
      expect(stored.databases).toEqual([]);
      await expect(page.locator('[data-role="who"]')).toHaveCount(0);
      await nothingBlocked();
    });
  });
}

flow(ownKeyMode);
flow(githubMode);
