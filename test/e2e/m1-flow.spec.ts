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
import { MOCK_GITHUB_ORIGIN, MOCK_VIEWER } from '../mock-github/app.ts';
import {
  M1_EXTERNAL_IMAGE, M1_GUIDE, M1_IMAGE, M1_OUTSIDE_PHRASE, M1_PATCHED_PHRASE, M1_PR, M1_SPEC, m1Number, m1ThreadId,
} from '../mock-github/fixtures.ts';
import type { MockGitHub, MockSubmittedReview, RecordedRequest } from '../mock-github/handlers.ts';
import { expectNoReports, serveBuilt, signIn, watch, type Seen, type Served } from './built-app';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './origins';
import { OWN_KEY, signInWithOwnKey, unlockOwnKeys } from './own-key';

const GATEWAY_URL = `${E2E_APP_ORIGIN}/api/gh/op`;
// The Worker serves an op only for the account the caller names (X-RMD-Uid, F-6): the mock's signed-in user.
const GATEWAY_HEADERS = { Origin: E2E_APP_ORIGIN, 'X-ReviewMD': '1', 'X-RMD-Uid': String(MOCK_VIEWER.id) };
const DIAGRAM = '[data-node="mermaid"]';

/**
 * The copy of the M1 PR one run uses: one per browser project (and per repeat), so projects and repeats running at once,
 * and retries, never share thread state in the shared mock. Chosen at test time, from the running project.
 */
type M1Target = { pr: PrRef; thread: string; listHash: RegExp; specHash: RegExp; threadCard: string };
function m1Target(project: string, repeatEachIndex: number): M1Target {
  const number = m1Number(project, repeatEachIndex);
  const pr: PrRef = { ...M1_PR, number };
  const thread = m1ThreadId(number);
  const prefix = `#/${pr.owner}/${pr.repo}/pull/${pr.number}`;
  return {
    pr, thread,
    listHash: new RegExp(`${prefix}$`),
    specHash: new RegExp(`${prefix}\\?file=${encodeURIComponent(M1_SPEC).replace(/\./g, '\\.')}$`),
    threadCard: `[data-review-card="${thread}"]`,
  };
}
const samePr = (a: PrRef | undefined, b: PrRef) => a !== undefined && a.owner === b.owner && a.repo === b.repo && a.number === b.number;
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
  /** Starts each comment's text, so a run's comments are told apart. */
  tagPrefix: string;
  /** How the PR link is pasted: the full address in one mode and the short form in the other, so both are covered. */
  link(pr: PrRef): string;
  /** Whether the app pages come from the built bundle under the production CSP (serveBuilt). */
  built: boolean;
  signIn(context: BrowserContext): Promise<{ page: Page; seen: Seen }>;
  /** Puts this run's PR back to the fixture's state where the mock is shared across runs. */
  reset(page: Page, pr: PrRef): Promise<void>;
  /** Where the mock's request log stands now. */
  mark(page: Page): Promise<number>;
  /** Successful mutations the mock answered on this run's PR since `mark`, by name. Counts are exact in both modes. */
  mutations(page: Page, since: number, pr: PrRef): Promise<OpName[]>;
  threads(page: Page, pr: PrRef): Promise<MockThread[]>;
  /** The reviews the mock recorded as submitted on this run's PR. */
  reviews(page: Page, pr: PrRef): Promise<MockSubmittedReview[]>;
  signOut(context: BrowserContext, page: Page): Promise<void>;
  /** What a person has to do after reloading the only tab, if anything (R261: "Your own key" locks, so unlock again). */
  afterReload?(context: BrowserContext, page: Page): Promise<void>;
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

/** The successful mutations in `log` that acted on `pr`, by name (other specs' and other runs' calls are left out). */
function mutationsOn(log: RecordedRequest[], pr: PrRef): OpName[] {
  return log
    .filter((r) => r.status === 200 && r.op !== null && (MUTATIONS as readonly string[]).includes(r.op) && samePr(r.pr, pr))
    .map((r) => r.op as OpName);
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
    tagPrefix: 'key',
    link: (pr) => `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}/files`,
    async signIn(context) {
      const watched: { seen?: Seen } = {};
      const signedIn = await signInWithOwnKey(context, { owner: M1_PR.owner, prepare: async (app) => { watched.seen = await watch(app); } });
      mock = signedIn.mock;
      if (!watched.seen) throw new Error('The page watcher was not installed');
      return { page: signedIn.app, seen: watched.seen };
    },
    async reset() { /* a fresh in-process mock per run */ },
    async mark() { return theMock().requests.length; },
    async mutations(_page, since, pr) { return mutationsOn(theMock().requests.slice(since), pr); },
    async reviews(_page, pr) { return theMock().reviews(pr); },
    async threads(_page, pr) {
      // The mock itself, asked the way the vault asks it (the stored query text, the key as the token).
      const res = await theMock().handle(new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: { authorization: `token ${OWN_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query: RMD_listThreads, variables: { ...pr, after: null } }),
      }));
      type Node = Omit<MockThread, 'comments'> & { comments: { nodes: MockThread['comments'] } };
      const body = await res.json() as { data: { repository: { pullRequest: { reviewThreads: { nodes: Node[] } } } } };
      return body.data.repository.pullRequest.reviewThreads.nodes.map((t) => ({
        id: t.id, path: t.path, subjectType: t.subjectType, line: t.line, isResolved: t.isResolved,
        comments: t.comments.nodes.map(({ body, state }) => ({ body, state })),
      }));
    },
    async afterReload(context, page) { await unlockOwnKeys(context, page); },
    async signOut(context, page) {
      // The app opens the Keys window from the click, since only the Keys window can erase saved keys.
      const popup = context.waitForEvent('page');
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      const keys = await popup;
      expect(new URL(keys.url()).origin).toBe(E2E_VAULT_ORIGIN);
      // R245: the keys are not erased silently; the page says how to erase them, and the Keys window asks (F-5).
      await expect(page.getByRole('alert')).toHaveText("You're signed out and your keys are locked. To also erase the keys saved on this device, answer Yes in the Keys window.");
      await expect(keys.getByRole('dialog')).toContainText('Do you also want to erase every key saved in Review-MD on this device?');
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
    tagPrefix: 'gh',
    link: (pr) => `${pr.owner}/${pr.repo}#${pr.number}`,
    async signIn(context) {
      const page = await context.newPage();
      const seen = await watch(page);
      await signIn(page); // also checks the reloaded page carries the production policy
      return { page, seen };
    },
    async reset(page, pr) {
      // The shared mock outlives a run (a retry, or a second run in one invocation): put this run's PR back to the
      // fixture (threads, comments, reviews), leaving the request log that other specs read alone.
      const res = await page.request.delete(`${MOCK_GITHUB_ORIGIN}/__pr`, { data: pr });
      expect(res.status(), 'the mock put the pull request back').toBe(200);
    },
    async mark(page) { return (await requestLog(page)).length; },
    async mutations(page, since, pr) { return mutationsOn((await requestLog(page)).slice(since), pr); },
    async reviews(page, pr) {
      return await (await page.request.post(`${MOCK_GITHUB_ORIGIN}/__reviews`, { data: pr })).json() as MockSubmittedReview[];
    },
    async threads(page, pr) {
      const threads: MockThread[] = [];
      let after: string | null = null;
      do {
        const r: OpResult<'listThreads'> = await api(page, 'listThreads', pr, { after });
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
 * R242, run in the page on the document body, or on the Source view's host (its editor is in a shadow root). Colors come
 * from computed styles; a translucent background is composited over whatever is behind it, up to the first opaque
 * ancestor, crossing shadow roots (white if none is). Text on a highlight needs 4.5:1; earmarks, the active highlight's
 * underline and the active card's outline need 3:1 against what is next to them. An earmark is measured against what is
 * painted under its middle (in the rendered view it sits in the gutter, `position: absolute`, outside its paragraph).
 */
function measureContrast(root: Element): { highlights: number; threads: string[]; textThreads: string[]; earmarks: number; earmarkThreads: string[]; outlines: number; failures: string[] } {
  const scope: ParentNode = root.shadowRoot ?? root;
  const up = (el: Element): Element | null => {
    const parent = el.parentNode;
    return el.parentElement ?? (parent instanceof ShadowRoot ? parent.host : null);
  };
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
    for (let at = el; at; at = up(at)) {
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

  /** What is painted under the middle of `el`, not counting `el` itself or what it holds. */
  const behind = (el: Element): Rgba => {
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    const hits = (el.getRootNode() as Document | ShadowRoot).elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return backdrop(hits.find((hit) => hit !== el && !el.contains(hit)) ?? up(el));
  };

  // Text on each highlight: the highlight itself and every element inside it that holds text.
  const highlights = [...scope.querySelectorAll('.rmd-hl')];
  const measuredText = new Set<string>(); // threads on whose highlight at least one text sample was measured
  for (const hl of highlights) {
    const holders = [hl, ...hl.querySelectorAll('*')].filter((el) => [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()));
    if (holders.length > 0) measuredText.add(hl.getAttribute('data-thread') ?? '');
    for (const el of holders) {
      const fg = over(parse(getComputedStyle(el).color), backdrop(el));
      check(`text on the highlight of ${hl.getAttribute('data-thread') ?? '?'} ("${(el.textContent ?? '').trim().slice(0, 30)}")`, fg, backdrop(el), 4.5);
    }
  }
  // Earmarks against what is actually behind them.
  const earmarks = [...scope.querySelectorAll('.rmd-earmark')];
  for (const mark of earmarks) {
    const bg = behind(mark);
    check(`earmark ${mark.className}`, over(parse(getComputedStyle(mark).color), bg), bg, 3);
  }
  // The active highlight's underline (an inset box-shadow) against the highlight, and the active card's outline against the margin.
  let outlines = 0;
  for (const hl of scope.querySelectorAll('.rmd-hl-active')) {
    const shadow = getComputedStyle(hl).boxShadow;
    if (shadow === 'none') continue;
    outlines++;
    check(`active highlight underline (${shadow})`, over(parse(shadow), backdrop(hl)), backdrop(hl), 3);
  }
  for (const card of document.querySelectorAll('.rmd-thread:has([aria-current="true"])')) {
    outlines++;
    check(`active card outline ${card.getAttribute('data-review-card') ?? ''}`, over(parse(getComputedStyle(card).borderTopColor), backdrop(card.parentElement)), backdrop(card.parentElement), 3);
  }
  const threads = [...new Set(highlights.map((h) => h.getAttribute('data-thread') ?? ''))].filter(Boolean);
  // Every earmark above was measured; these are the threads they belong to (an earmark carries its thread in data-earmark-thread).
  const earmarkThreads = [...new Set(earmarks.map((m) => m.getAttribute('data-earmark-thread') ?? ''))].filter(Boolean);
  return { highlights: threads.length, threads, textThreads: [...measuredText].filter(Boolean), earmarks: earmarks.length, earmarkThreads, outlines, failures };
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
    const tag = `${mode.tagPrefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const inside = `Inside the change ${tag}`;
    const outside = `Outside the change ${tag}`;
    const reply = `Reply ${tag}`;

    let context: BrowserContext;
    let page: Page;
    let served: Served | null = null;
    let seen: Seen;
    let since = 0;
    /** This run's copy of the M1 PR, set in beforeAll from the running project. */
    let t: M1Target;

    const nothingBlocked = async () => {
      if (served) await expectNoReports(page, served);
      expect(seen.enforced).toEqual([]);
      expect(seen.reportOnly).toEqual([]);
      expect(seen.console).toEqual([]);
    };
    const expectMutations = async (expected: Partial<Record<OpName, number>>) => {
      // Exact in both modes: only this run's PR is counted, and the PR is put back to the fixture before the flow.
      await expect.poll(async () => {
        const counts = countOps(await mode.mutations(page, since, t.pr));
        return Object.entries(expected).every(([op, n]) => (counts[op as OpName] ?? 0) === n) ? 'ok' : JSON.stringify(counts);
      }).toBe('ok');
    };
    const docBody = () => page.locator('[data-role="doc-body"]');

    test.beforeAll(async ({ browser }, testInfo) => {
      t = m1Target(testInfo.project.name, testInfo.repeatEachIndex);
      context = await browser.newContext({ baseURL: E2E_APP_ORIGIN, colorScheme: 'light' });
      if (mode.built) served = await serveBuilt(context);
    });

    test.afterAll(async () => { await context?.close(); });

    test('1. sign in and paste the pull request link', async () => {
      ({ page, seen } = await mode.signIn(context));
      await mode.reset(page, t.pr);
      since = await mode.mark(page);

      await page.getByLabel('Paste a pull request link').fill(mode.link(t.pr));
      await page.getByRole('button', { name: 'Open' }).click();
      await expect(page).toHaveURL(t.listHash);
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
      await expect(page).toHaveURL(t.specHash);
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
      await expect(page.locator(t.threadCard)).toContainText('Should the sign-off name a person?');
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
      const card = page.locator(t.threadCard);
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
      const threads = await mode.threads(page, t.pr);
      const withBody = (text: string) => threads.find((th) => th.comments.some((c) => c.body.includes(text)));
      const line = withBody(inside);
      expect(line).toMatchObject({ path: M1_SPEC, subjectType: 'LINE', line: 5 });
      expect(line!.comments.every((c) => c.state === 'PENDING')).toBe(true);
      const file = withBody(outside);
      expect(file).toMatchObject({ path: M1_SPEC, subjectType: 'FILE', line: null });
      // H2: the visible quote is a fenced block inside a block quote, so its text is shown as written.
      expect(file!.comments[0]!.body.startsWith(`> \`\`\`\n> ${M1_OUTSIDE_PHRASE}\n> \`\`\`\n\n`), 'the file comment starts with the selected quote').toBe(true);
      const replied = threads.find((th) => th.id === t.thread);
      expect(replied?.comments.find((c) => c.body.includes(reply))).toMatchObject({ state: 'PENDING' });
      expect(replied?.comments.find((c) => c.body.includes(reply))?.body).toContain('@reviewer-a');
    });

    test('4. resolve and unresolve, and toggle Show resolved', async () => {
      const card = page.locator(t.threadCard);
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
      expect((await mode.threads(page, t.pr)).find((th) => th.id === t.thread)?.isResolved).toBe(false);
    });

    // R242 for the pending drafts: before step 5 submits them, their highlights, earmarks and outlines are measured in
    // both themes, in the rendered document and in the Source view.
    const pickTheme = async (value: 'light' | 'dark' | 'system') => {
      await page.getByLabel('Theme').selectOption(value);
    };
    const expectShown = async (theme: 'light' | 'dark') => {
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('body')).toHaveCSS('background-color', theme === 'dark' ? 'rgb(13, 17, 23)' : 'rgb(255, 255, 255)');
    };
    /** Measures contrast in both themes, rendered and Source; `minThreads` distinct highlighted threads, `drafts` of them not the open thread. */
    const expectContrast = async (what: string, o: { minThreads: number; minOthers: number; activeCard: Locator; drafts?: Locator[] }) => {
      // Each expected pending draft, by its thread id (the card's data-review-card).
      const draftIds: string[] = [];
      for (const draft of o.drafts ?? []) {
        const id = await draft.getAttribute('data-review-card');
        expect(id, `${what}: a draft card with a thread id`).toBeTruthy();
        draftIds.push(id!);
      }
      const header = o.activeCard.locator('.rmd-thread-header');
      await header.click();
      await expect(header).toHaveAttribute('aria-current', 'true');
      const source = page.locator('[data-role="source-view"]');
      for (const theme of ['light', 'dark'] as const) {
        await pickTheme(theme);
        await expectShown(theme);
        await expect(docBody().locator('.rmd-hl-active').first()).toBeVisible();
        const found = await docBody().evaluate(measureContrast);
        expect(found.highlights, `${what}, ${theme}: highlighted threads measured`).toBeGreaterThanOrEqual(o.minThreads);
        expect(found.threads.filter((id) => id !== t.thread).length, `${what}, ${theme}: highlights other than the open thread`).toBeGreaterThanOrEqual(o.minOthers);
        expect(found.earmarks, `${what}, ${theme}: earmarks measured`).toBeGreaterThanOrEqual(1);
        expect(found.outlines, `${what}, ${theme}: outlines measured`).toBeGreaterThanOrEqual(2);
        expect(found.failures, `${what}, ${theme}: contrast below the minimum`).toEqual([]);
        for (const id of draftIds) {
          expect(found.textThreads, `${what}, ${theme}: text on the highlight of draft ${id} measured`).toContain(id);
          expect(found.earmarkThreads, `${what}, ${theme}: earmark of draft ${id} measured`).toContain(id);
        }

        // The same highlights in the Source view (rmd-hl and rmd-hl-active in SourceView.tsx), then back.
        await page.getByRole('button', { name: 'Source', exact: true }).click();
        await expect(source.locator('.cm-content')).toBeVisible();
        await expect(source.locator('.rmd-hl').first()).toBeVisible();
        const inSource = await source.evaluate(measureContrast);
        expect(inSource.highlights, `${what}, ${theme}, Source: highlighted threads measured`).toBeGreaterThanOrEqual(o.minThreads);
        expect(inSource.threads.filter((id) => id !== t.thread).length, `${what}, ${theme}, Source: highlights other than the open thread`).toBeGreaterThanOrEqual(o.minOthers);
        expect(inSource.earmarks, `${what}, ${theme}, Source: earmarks measured`).toBeGreaterThanOrEqual(1);
        expect(inSource.outlines, `${what}, ${theme}, Source: outlines measured`).toBeGreaterThanOrEqual(2);
        expect(inSource.failures, `${what}, ${theme}, Source: contrast below the minimum`).toEqual([]);
        for (const id of draftIds) {
          expect(inSource.textThreads, `${what}, ${theme}, Source: text on the highlight of draft ${id} measured`).toContain(id);
          expect(inSource.earmarkThreads, `${what}, ${theme}, Source: earmark of draft ${id} measured`).toContain(id);
        }
        await page.getByRole('button', { name: 'Rendered', exact: true }).click();
        await expect(docBody().getByText('Reviewers sign off at the end.')).toBeVisible();
      }
      await pickTheme('light');
      await expectShown('light');
    };

    test('4b. the pending drafts\' highlights, earmarks and outlines have enough contrast in both themes (R242)', async () => {
      // The line draft is the active thread: its highlight carries the underline and its card the outline.
      await expectContrast('pending drafts', {
        minThreads: 2, minOthers: 1, activeCard: page.locator('[data-review-card]', { hasText: inside }),
        // Both pending drafts (the line draft and the file draft with its quote), not just any two highlights.
        drafts: [page.locator('[data-review-card]', { hasText: inside }), page.locator('[data-review-card]', { hasText: outside })],
      });
      await expectMutations({ submitReview: 0 }); // nothing was submitted here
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
      // It was submitted as an approval, not as a plain comment (the success message is the same for both).
      await expect.poll(() => mode.reviews(page, t.pr), { message: 'the mock recorded one APPROVE review on this PR' })
        .toEqual([{ id: expect.any(String), event: 'APPROVE', state: 'APPROVED' }]);
      const threads = await mode.threads(page, t.pr);
      for (const text of [inside, outside, reply]) {
        const comment = threads.flatMap((th) => th.comments).find((c) => c.body.includes(text));
        expect(comment?.state, text).toBe('SUBMITTED');
      }
      // A fresh load shows them as posted comments, not drafts.
      await page.reload();
      await mode.afterReload?.(context, page);
      await expect(docBody().getByText('Reviewers sign off at the end.')).toBeVisible({ timeout: 30_000 });
      for (const text of [inside, outside]) {
        const card = page.locator('[data-review-card]', { hasText: text });
        await expect(card).toBeVisible();
        await expect(card.getByText('Draft', { exact: true })).toHaveCount(0);
      }
      await expect(page.locator(t.threadCard)).toContainText(`${reply} @reviewer-a`);
      await expect(opener).toHaveText('Submit review');
      await nothingBlocked();
    });

    // Part A2. The accessibility checks (step 7) run before the theme step (6) so that a failure in one does not hide the
    // other's result in this serial suite; both still run before sign-out. State here: signed in, spec.md open after a
    // reload, the review submitted (the two drafts and the reply are now posted comments), nothing pending.

    test('7a. axe finds no serious or critical problem, in light and dark (R241)', async () => {
      const card = page.locator(t.threadCard);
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
      // The open thread is active: the underline on its highlight and the outline on its card. Highlights: the open
      // thread's line, the posted line comment's line, and the file comment's quote.
      await expectContrast('posted comments', { minThreads: 2, minOthers: 1, activeCard: page.locator(t.threadCard) });
    });

    test('7c. every control is reached by Tab, focus stays visible, and Shift+Tab goes back (R243)', async () => {
      await pickTheme('light');
      await expect(docBody().getByText('Reviewers sign off at the end.')).toBeVisible();
      // From the top: nothing focused, and the sequential focus starting point moved to the header by a click on its
      // padding (a blur alone keeps the old starting point in Chromium). Firefox has no separate starting point: with
      // nothing focused it starts from the selection, and the click leaves a caret inside the "Review-MD" link's text,
      // so Tab would begin after that link. Clearing the selection makes Firefox start from the top of the document too.
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        window.scrollTo(0, 0);
        (window as unknown as { __rmdFocusIds: WeakMap<Element, number> }).__rmdFocusIds = new WeakMap();
      });
      await page.mouse.click(1, 1);
      await page.evaluate(() => window.getSelection()?.removeAllRanges());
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

    test('6. theme: dark, light, then match my device, with the diagram drawn again each time (R244)', async () => {
      const diagram = docBody().locator(DIAGRAM);
      const host = diagram.locator('[data-role="mermaid-host"]');
      const FRAMES = '[data-role="doc-body"] [data-node="mermaid"] [data-role="mermaid-host"] iframe';
      // Every switch below changes the effective theme, and before each one the diagram's current frame is remembered
      // (in a page-side WeakSet, so the DOM ProseMirror observes is untouched). Afterwards only a frame that was not there
      // before, on a host marked drawn in the new theme, counts: old state cannot pass.
      const markOld = async () => {
        await diagram.scrollIntoViewIfNeeded();
        const old = await page.evaluate((selector) => {
          const frames = [...document.querySelectorAll(selector)];
          (window as unknown as { __rmdOldFrames: WeakSet<Element> }).__rmdOldFrames = new WeakSet(frames);
          return frames.length;
        }, FRAMES);
        expect(old, 'a drawn frame to replace').toBe(1);
      };
      const drawnAgainIn = async (theme: 'light' | 'dark') => {
        await diagram.scrollIntoViewIfNeeded();
        // `data-drawn-theme` is set on the host only when a draw in that theme finishes (src/mermaid/frame-manager.ts).
        await expect.poll(() => page.evaluate((selector) => {
          const old = (window as unknown as { __rmdOldFrames: WeakSet<Element> }).__rmdOldFrames;
          return [...document.querySelectorAll(selector)].map((frame) => ({
            fresh: !old.has(frame),
            drawn: frame.closest('[data-role="mermaid-host"]')?.getAttribute('data-drawn-theme') ?? null,
          }));
        }, FRAMES), { message: `the diagram is drawn again, in a new frame, in ${theme}`, timeout: 15_000 }).toEqual([{ fresh: true, drawn: theme }]);
        await expect(host.locator('iframe')).toHaveCount(1);
        await expect(diagram.frameLocator('iframe').locator('svg')).toBeVisible({ timeout: 15_000 });
        await expect(diagram.locator('[data-role="mermaid-fallback"]')).toHaveCount(0);
      };
      const switchTo = async (pick: () => Promise<void>, theme: 'light' | 'dark') => {
        await markOld();
        await pick();
        await expectShown(theme);
        await drawnAgainIn(theme);
      };

      // 7c left the page light, with the diagram drawn light.
      await expectShown('light');
      await expect(host).toHaveAttribute('data-drawn-theme', 'light', { timeout: 15_000 });
      await switchTo(() => pickTheme('dark'), 'dark');
      await switchTo(() => pickTheme('light'), 'light');

      // Match my device: the device says the opposite of the page first (no change while the page is set to light),
      // then the choice follows it, then the device flips back.
      await page.emulateMedia({ colorScheme: 'dark' });
      await expectShown('light');
      await switchTo(() => pickTheme('system'), 'dark');
      await switchTo(() => page.emulateMedia({ colorScheme: 'light' }), 'light');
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
