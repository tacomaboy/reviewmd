/// <reference lib="dom" />
import { expect, test, type ConsoleMessage, type Frame, type Locator, type Page, type Request, type Response, type Route, type TestInfo } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { budget, TIMING_TRACE } from './budget';
import { builtHeaders, expectNoReports, REPORT_PATH, serveBuilt, serveFileText, signIn, watch } from './built-app';
import { E2E_APP_ORIGIN } from './origins';

const CORPUS = join(process.cwd(), 'test', 'corpus', 'xss');
const SANDBOX_PAGE = '/sandbox/mermaid';
const SANDBOX_SCRIPT = '/sandbox/mermaid-sandbox.js';
const LIMIT_MS = budget(1500);
const LIST = '/#/acme/docs/pull/1';
const FLOWCHART = 'flowchart TD\n  A[Start] --> B[Finish]';
const DIAGRAM = '[data-node="mermaid"]';
const fence = (source: string) => `\`\`\`mermaid\n${source}\n\`\`\`\n`;
// The stall limits here time the page's main thread, so no DOM snapshots in the retry's trace (./budget.ts).
test.use({ trace: TIMING_TRACE });

async function diagramRendered(diagram: Locator): Promise<void> {
  await expect(diagram.frameLocator('iframe').locator('svg')).toBeVisible({ timeout: 15_000 });
  await expect(diagram.getByText('Drawing the diagram…')).toHaveCount(0);
}

async function report(testInfo: TestInfo, name: string, result: object): Promise<void> {
  const body = JSON.stringify(result);
  console.log(`${name} ${body}`);
  await testInfo.attach(name, { contentType: 'application/json', body });
}

type Stall = { longTaskMs: number; loafMs: number; gapMs: number };
type StallWindow = { mermaidStall: { read(): Stall; stop(): void } };

async function startStallMonitor(page: Page, sendHeartbeat = false): Promise<void> {
  await page.evaluate((sendHeartbeat) => {
    const start = performance.now();
    let beat = start;
    let reported = start;
    let gapMs = 0;
    let longTaskMs = 0;
    let loafMs = 0;
    const timer = window.setInterval(() => {
      const now = performance.now();
      gapMs = Math.max(gapMs, now - beat);
      beat = now;
      if (sendHeartbeat && now - reported >= 50) {
        console.debug('S8 heartbeat');
        reported = now;
      }
    }, 4);
    const longest = (entries: PerformanceEntry[], max: number) => {
      for (const entry of entries) if (entry.startTime >= start) max = Math.max(max, entry.duration);
      return max;
    };
    const tasks = new PerformanceObserver((list) => { longTaskMs = longest(list.getEntries(), longTaskMs); });
    const frames = new PerformanceObserver((list) => { loafMs = longest(list.getEntries(), loafMs); });
    tasks.observe({ type: 'longtask' });
    frames.observe({ type: 'long-animation-frame' });
    (window as unknown as StallWindow).mermaidStall = {
      read: () => ({
        longTaskMs: longest(tasks.takeRecords(), longTaskMs),
        loafMs: longest(frames.takeRecords(), loafMs),
        gapMs: Math.max(gapMs, performance.now() - beat),
      }),
      stop: () => { clearInterval(timer); tasks.disconnect(); frames.disconnect(); },
    };
  }, sendHeartbeat);
}

/** The frames the app's frame manager created: every frame whose address is the sandbox page. */
// A frame being created can still have an empty address, which is not a URL.
const sandboxFrames = (page: Page): Frame[] => page.frames().filter((frame) => URL.canParse(frame.url()) && new URL(frame.url()).pathname === SANDBOX_PAGE);

// F3 detectors. Each corpus payload is written so that, if it ran or its CSS escaped, one of these shows in its own frame.
type Probe = {
  pwned: unknown;
  protoKeys: string[];
  inheritsMarker: boolean;
  styles: { selector: string; background: string; image: string; display: string }[];
  /** Selectors in the frame's stylesheets that are not confined to the diagram's own subtree. */
  escapingSelectors: string[];
};
const PROBE_ELEMENTS = ['html', 'body', 'svg'];
const PAYLOAD_COLORS = ['rgb(255, 0, 0)', 'rgb(0, 128, 0)', 'rgb(220, 20, 60)']; // red, green, crimson

const probeFrame = (frame: Frame): Promise<Probe> => frame.evaluate((selectors) => ({
  pwned: (window as unknown as { rmdPwned?: unknown }).rmdPwned ?? null,
  protoKeys: Object.keys(Object.prototype),
  inheritsMarker: 'mermaidPrototypePollutionMarker' in {},
  styles: selectors.flatMap((selector) => {
    const element = document.querySelector(selector);
    if (!element) return [];
    const style = getComputedStyle(element);
    return [{ selector, background: style.backgroundColor, image: style.backgroundImage, display: style.display }];
  }),
  // Stylesheet scope: Mermaid scopes every rule under `#rmd-diagram` and emits them flat. A selector that does not start
  // with it, one whose first combinator after it is a sibling combinator, or any rule nested in a style rule means a
  // payload closed its scope (a `}` breakout) or reached the diagram's siblings, even when no element it matches exists.
  escapingSelectors: (() => {
    const out: string[] = [];
    // CSS whitespace only. JS `\s` also matches U+00A0 and other Unicode spaces, which CSS allows inside a name.
    const SPACE = /[ \t\n\r\f]/;
    const isSpace = (c: string | undefined): boolean => c !== undefined && SPACE.test(c);
    const trimSpace = (text: string): string => text.replace(/^[ \t\n\r\f]+|[ \t\n\r\f]+$/g, '');
    // The one rule a library adds itself: cytoscape (the architecture diagram's layout library) puts
    // `<style>.__________cytoscape_container { position: relative; }</style>` first in the frame's head. It is exempt only
    // in a head sheet, with that exact selector and `position: relative` as its only declaration.
    const isCytoscapeRule = (rule: CSSStyleRule, inHead: boolean): boolean =>
      inHead
      && rule.selectorText === '.__________cytoscape_container'
      && rule.style.length === 1
      && rule.style.getPropertyValue('position') === 'relative'
      && rule.style.getPropertyPriority('position') === ''
      && rule.cssRules.length === 0;
    // At a backslash: 1-6 hex digits plus one optional whitespace character, or else the next character, is part of the
    // name. Returns the index of the last character consumed.
    const skipEscape = (text: string, at: number): number => {
      let j = at + 1;
      if (j >= text.length) return at;
      if (!/[0-9a-fA-F]/.test(text[j]!)) return j;
      let digits = 0;
      while (j < text.length && digits < 6 && /[0-9a-fA-F]/.test(text[j]!)) { j++; digits++; }
      if (j < text.length && isSpace(text[j])) j++;
      return j - 1;
    };
    const split = (text: string): string[] => {
      const parts: string[] = [];
      let depth = 0;
      let start = 0;
      let quote = '';
      for (let i = 0; i < text.length; i++) {
        const c = text[i]!;
        if (c === '\\') { i = skipEscape(text, i); continue; }
        if (quote) { if (c === quote) quote = ''; continue; }
        if (c === '"' || c === "'") quote = c;
        else if (c === '(' || c === '[') depth++;
        else if (c === ')' || c === ']') depth--;
        else if (c === ',' && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
      }
      parts.push(text.slice(start));
      return parts.map(trimSpace).filter(Boolean);
    };
    const escapes = (selector: string): boolean => {
      const head = /^#rmd-diagram(?=$|[ \t\n\r\f>.:[#])/.exec(selector);
      if (!head) return true;
      // The first combinator after the leading compound, at bracket depth 0.
      let depth = 0;
      let quote = '';
      let i = head[0].length;
      for (; i < selector.length; i++) {
        const c = selector[i]!;
        if (c === '\\') { i = skipEscape(selector, i); continue; }
        if (quote) { if (c === quote) quote = ''; continue; }
        if (c === '"' || c === "'") quote = c;
        else if (c === '(' || c === '[') depth++;
        else if (c === ')' || c === ']') depth--;
        else if (depth === 0 && (c === '>' || c === '+' || c === '~' || isSpace(c))) break;
      }
      while (i < selector.length && isSpace(selector[i])) i++;
      return selector[i] === '+' || selector[i] === '~';
    };
    const walk = (rules: CSSRuleList, nested: boolean, inHead: boolean): void => {
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSImportRule) {
          out.push(`@import ${rule.href}`);
        } else if (rule instanceof CSSStyleRule) {
          if (!nested && isCytoscapeRule(rule, inHead)) continue;
          for (const selector of split(rule.selectorText)) {
            if (nested || escapes(selector)) out.push(selector);
          }
          walk(rule.cssRules, true, inHead);
        } else if (rule instanceof CSSKeyframesRule || rule instanceof CSSFontFaceRule) {
          continue;
        } else if ('cssRules' in rule) {
          walk((rule as CSSGroupingRule).cssRules, nested, inHead); // @media, @supports, @layer, @container
        }
      }
    };
    // Every sheet: in the head, in the body, and adopted. Only cytoscape's own head rule above is exempt.
    for (const sheet of [...Array.from(document.styleSheets), ...document.adoptedStyleSheets]) {
      const owner = sheet.ownerNode;
      const inHead = owner !== null && document.head.contains(owner);
      try { walk(sheet.cssRules, false, inHead); } catch { /* a sheet that cannot be read has no rules to check */ }
    }
    return out;
  })(),
}), PROBE_ELEMENTS);

/** What a probe shows: empty when nothing fired. */
const fired = (probe: Probe): string[] => [
  ...(probe.pwned !== null ? ['rmdPwned'] : []),
  ...probe.protoKeys.map((key) => `Object.prototype.${key}`),
  ...(probe.inheritsMarker ? ['Object.prototype marker'] : []),
  ...probe.escapingSelectors.map((selector) => `selector ${selector}`),
  ...probe.styles.flatMap((s) => [
    PAYLOAD_COLORS.includes(s.background) ? `${s.selector} background ${s.background}` : '',
    s.image !== 'none' ? `${s.selector} background-image ${s.image}` : '',
    s.display === 'none' ? `${s.selector} display none` : '',
  ].filter(Boolean)),
];

test('the sandbox response makes the frame opaque and blocks Worker scripts', async ({ page }) => {
  const source = "postMessage('started')";
  await serveBuilt(page.context());
  await page.route(`${E2E_APP_ORIGIN}/__mermaid-probe`, (route) => route.fulfill({
    headers: builtHeaders(),
    contentType: 'text/html',
    // Exercise the response's sandbox directive on its own.
    body: '<!doctype html><iframe src="/sandbox/mermaid"></iframe>',
  }));
  await page.route(`${E2E_APP_ORIGIN}/sandbox/worker-probe.js`, (route) => route.fulfill({
    headers: builtHeaders('/sandbox/worker-probe.js'),
    contentType: 'text/javascript',
    body: source,
  }));
  await page.goto('/__mermaid-probe');
  const frame = page.frame({ url: `${E2E_APP_ORIGIN}/sandbox/mermaid` });
  expect(frame).not.toBeNull();
  const { origin, results } = await frame!.evaluate(async (source) => {
    const blob = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const urls = [new URL('/sandbox/worker-probe.js', document.URL).href, 'data:text/javascript,' + encodeURIComponent(source), blob];
    const types = ['classic', 'module'] as const;
    const results = await Promise.all(urls.flatMap((url) => types.map((type) => new Promise<string>((resolve) => {
      try {
        const worker = new Worker(url, { type });
        const done = (result: string) => { clearTimeout(timer); worker.terminate(); resolve(result); };
        const timer = setTimeout(() => done('no result'), 2_000);
        worker.onmessage = () => done('started');
        worker.onerror = () => done('blocked');
      } catch (e) {
        resolve(e instanceof DOMException && e.name === 'SecurityError' ? 'blocked' : String(e));
      }
    }))));
    URL.revokeObjectURL(blob);
    return { origin: window.origin, results };
  }, source);
  expect(origin).toBe('null');
  expect(results).toEqual(Array(6).fill('blocked'));
});

test('opening the sandbox directly does not accept a render port', async ({ page }) => {
  await serveBuilt(page.context());
  await page.goto(SANDBOX_PAGE);
  const reply = await page.evaluate(() => new Promise<unknown>((resolve) => {
    const channel = new MessageChannel();
    const done = (value: unknown) => { channel.port1.close(); resolve(value); };
    channel.port1.onmessage = ({ data }) => { clearTimeout(timer); done(data); };
    const timer = setTimeout(() => done(null), 750);
    // In a top-level document self is also parent, so this would pass the source check if a listener were installed.
    window.postMessage({ type: 'rmd-mermaid-port', v: 1 }, '*', [channel.port2]);
    channel.port1.postMessage({ id: 1, type: 'render', source: 'flowchart TD\nA --> B', theme: 'light' });
  }));
  expect(reply).toBeNull();
  await expect(page.locator('body')).toBeEmpty();
});

// S8 runs in the installed Google Chrome (the chrome-s8 project in playwright.config.ts): full Playwright Chromium
// cannot start on this machine. Run with: RMD_S8=1 npx playwright test test/e2e/mermaid.spec.ts --project chrome-s8
test.describe('S8 in Google Chrome (first probe)', () => {
  test.beforeEach(() => { test.skip(test.info().project.name !== 'chrome-s8', 'S8 runs only in the chrome-s8 project (RMD_S8=1)'); });

  test('S8: the opaque frame loads the explicit-origin script and draws in isolation', async ({ browser }, testInfo) => {
    const context = await browser.newContext({ baseURL: E2E_APP_ORIGIN });
    const page = await context.newPage();
    const served = await serveBuilt(context);
    await serveFileText(context, () => `# Before the diagram\n\n${fence(FLOWCHART)}\nAfter the diagram.\n`);
    const seen = await watch(page);
    await signIn(page);
    await page.goto(LIST);
    const file = page.getByRole('link', { name: /docs\/spec\.md/ });
    await expect(file).toBeVisible();
    const editor = page.locator('[data-role="doc-body"] .ProseMirror');
    const diagram = editor.locator(DIAGRAM);
    const frame = diagram.locator('iframe');
    let releaseSandbox!: () => void;
    const sandboxHeld = new Promise<void>((resolve) => { releaseSandbox = resolve; });
    const sandboxUrl = E2E_APP_ORIGIN + SANDBOX_PAGE;
    const holdSandbox = async (route: Route) => {
      await sandboxHeld;
      await route.fallback();
    };
    await page.route(sandboxUrl, holdSandbox);
    const navigation: string[] = [];
    const requests: string[] = [];
    let scriptStatus: number | null = null;
    let scriptExecuted = false;
    let origin: string | null = null;
    let csp: string | null = null;
    const snapshot = () => editor.evaluate((element, selector) => {
      const clone = element.cloneNode(true) as Element;
      clone.querySelector(selector)?.replaceChildren();
      return clone.outerHTML;
    }, DIAGRAM);
    const onNavigation = (frame: Frame) => navigation.push(frame.url());
    const onRequest = (request: Request) => requests.push(request.url());
    const onResponse = (response: Response) => {
      if (response.url() === E2E_APP_ORIGIN + SANDBOX_SCRIPT) scriptStatus = response.status();
    };
    page.on('response', onResponse);
    page.context().on('request', onRequest);
    try {
      await file.click();
      await expect(frame).toHaveCount(1);
      await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
      await expect(frame).toHaveAttribute('inert', '');
      await expect(frame).toHaveAttribute('tabindex', '-1');
      await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
      const before = await snapshot();
      const url = page.url();
      page.on('framenavigated', onNavigation);
      const response = page.waitForResponse(sandboxUrl);
      releaseSandbox();
      csp = await (await response).headerValue('content-security-policy');
      await diagramRendered(diagram);
      scriptExecuted = true;
      const sandbox = page.frame({ url: sandboxUrl })!;
      // Recorded for the report only: the frame boundary itself is asserted in the default project ("the frame boundary holds").
      origin = await sandbox.evaluate(() => window.origin);
      await expectNoReports(page, served);
      expect(seen.enforced).toEqual([]);
      expect(seen.reportOnly).toEqual([]);
      expect(seen.console).toEqual([]);
      expect(csp).toContain(`script-src ${E2E_APP_ORIGIN}/sandbox/`);
      expect(scriptStatus).toBe(200);
      expect(await snapshot()).toBe(before);
      await expect(editor.locator('svg')).toHaveCount(0);
      expect(page.url()).toBe(url);
      expect(page.context().pages()).toEqual([page]);
      expect(navigation).toEqual([sandboxUrl]);
      expect(requests.filter((request) => {
        const url = new URL(request);
        return url.origin !== E2E_APP_ORIGIN || !(
          url.pathname.startsWith('/assets/')
          || ['/', '/api/config', '/api/session', '/api/gh/op', REPORT_PATH, SANDBOX_PAGE, SANDBOX_SCRIPT].includes(url.pathname)
        );
      })).toEqual([]);
    } finally {
      releaseSandbox();
      await page.unroute(sandboxUrl, holdSandbox);
      page.off('framenavigated', onNavigation);
      page.off('response', onResponse);
      page.context().off('request', onRequest);
      await report(testInfo, 'S8 script load', { chromium: browser.version(), scriptStatus, scriptExecuted, origin, csp });
      await context.close();
    }
  });
});

test.describe('Mermaid in the built app', () => {
  // Share the sign-in, which is rate limited by address.
  test.describe.configure({ mode: 'serial' });
  let page: Page;
  let current: string;
  let served: Awaited<ReturnType<typeof serveBuilt>>;
  let seen: Awaited<ReturnType<typeof watch>>;

  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext({ baseURL: E2E_APP_ORIGIN });
    page = await context.newPage();
    served = await serveBuilt(context);
    await serveFileText(context, () => current);
    seen = await watch(page);
    await signIn(page);
  });

  test.afterAll(async () => { await page?.context().close(); });

  async function fileLink(source: string): Promise<Locator> {
    current = source;
    await page.goto(LIST);
    const file = page.getByRole('link', { name: /docs\/spec\.md/ });
    await expect(file).toBeVisible();
    return file;
  }

  test('a bounded flowchart stays within the main-tab stall limit', async ({ browser }, testInfo) => {
    const edges = Array.from({ length: 10 }, (_, from) =>
      Array.from({ length: 10 }, (_, to) => `A${from} --> B${to}`).join('\n'),
    ).join('\n');
    const file = await fileLink(fence(`flowchart LR\n${edges}`));
    await startStallMonitor(page);
    await file.click();
    await diagramRendered(page.locator(DIAGRAM));
    // Let painting and overdue heartbeat ticks complete before reading the high-water marks.
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 10)))));
    await page.waitForTimeout(1000);
    const stall = await page.evaluate(() => {
      const monitor = (window as unknown as StallWindow).mermaidStall;
      const result = monitor.read();
      monitor.stop();
      return result;
    });
    await report(testInfo, 'Mermaid flowchart stall', { chromium: browser.version(), ...stall });
    expect(Math.max(stall.longTaskMs, stall.loafMs, stall.gapMs)).toBeLessThanOrEqual(LIMIT_MS);
  });

  test('the watchdog removes a silent frame after ten seconds and shows its source', async () => {
    const file = await fileLink(fence(FLOWCHART));
    const url = E2E_APP_ORIGIN + SANDBOX_PAGE;
    const blank = (route: Route) => route.fulfill({
      headers: builtHeaders(SANDBOX_PAGE), contentType: 'text/html', body: '<!doctype html><title>Silent diagram</title>',
    });
    await page.route(url, blank);
    type WatchdogWindow = Window & { mermaidWatchdogElapsed?: number };
    try {
      await page.evaluate((selector) => {
        let mountedAt: number | undefined;
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            if (!(record.target instanceof Element) || !record.target.matches(selector)) continue;
            if ([...record.addedNodes].some((node) => node instanceof HTMLIFrameElement)) mountedAt = performance.now();
            if (mountedAt !== undefined && [...record.removedNodes].some((node) => node instanceof HTMLIFrameElement)) {
              observer.disconnect();
              (window as WatchdogWindow).mermaidWatchdogElapsed = performance.now() - mountedAt;
            }
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
      }, '[data-role="mermaid-host"]');
      await file.click();
      const diagram = page.locator(DIAGRAM);
      await expect(diagram.locator('iframe')).toHaveCount(1);
      await expect(diagram.getByText('This diagram took too long to draw.', { exact: false })).toBeVisible({ timeout: 13_000 });
      await expect(diagram.locator('iframe')).toHaveCount(0);
      await expect(diagram.locator('pre code')).toHaveText(FLOWCHART);
      const elapsed = await page.evaluate(() => (window as WatchdogWindow).mermaidWatchdogElapsed);
      expect(elapsed).toBeGreaterThanOrEqual(9_950);
    } finally {
      await page.unroute(url, blank);
    }
  });

  test('the 51st diagram shows its source and can be drawn on request', async () => {
    const lastSource = 'flowchart TD\n  A[Diagram 51] --> B[Finish]';
    const file = await fileLink(`${Array.from({ length: 50 }, () => fence(FLOWCHART)).join('\n')}\n${fence(lastSource)}`);
    await file.click();
    const diagrams = page.locator(DIAGRAM);
    await expect(diagrams).toHaveCount(51);
    await expect(diagrams.nth(49).getByRole('button', { name: 'Draw this diagram' })).toHaveCount(0);
    const last = diagrams.last();
    const draw = last.getByRole('button', { name: 'Draw this diagram' });
    await expect(last.locator('pre code')).toHaveText(lastSource);
    await expect(last.locator('iframe')).toHaveCount(0);
    await expect(draw).toBeVisible();
    await draw.click();
    await diagramRendered(last);
    await expect(draw).toHaveCount(0);
  });

  test('every advisory proof of concept ends in a frame or a source fallback and leaves the app untouched', async ({ browser }, testInfo) => {
    test.setTimeout(150_000);
    const names = readdirSync(CORPUS).filter((name) => name.endsWith('.mmd')).sort();
    expect(names).toHaveLength(11);
    const file = await fileLink(`# Advisory corpus\n\n${names.map((name) => fence(readFileSync(join(CORPUS, name), 'utf8').trimEnd())).join('\n')}\nAfter the corpus.\n`);
    const editor = page.locator('[data-role="doc-body"] .ProseMirror');
    const diagrams = editor.locator(DIAGRAM);
    const snapshot = () => editor.evaluate((element, selector) => {
      const clone = element.cloneNode(true) as Element;
      for (const host of clone.querySelectorAll(selector)) host.replaceChildren();
      return { text: clone.textContent, count: clone.querySelectorAll('*').length };
    }, DIAGRAM);
    const requests: string[] = [];
    const navigations: string[] = [];
    const frameNavigations: string[] = [];
    const onRequest = (request: Request) => requests.push(request.url());
    const onNavigation = (frame: Frame) => { (frame === page.mainFrame() ? navigations : frameNavigations).push(frame.url()); };
    await page.goto(LIST);
    await expect(file).toBeVisible();
    await page.evaluate(() => {
      const w = window as unknown as { rmdMessages: unknown[] };
      w.rmdMessages = [];
      // Mermaid frames are opaque, so their messages carry the origin "null"; the probe payloads send "rmd-pwned".
      window.addEventListener('message', (event) => {
        if (event.origin === 'null' || String(event.data).includes('rmd-pwned')) w.rmdMessages.push({ origin: event.origin, data: String(event.data) });
      }, true);
    });
    const title = await page.title();
    await startStallMonitor(page);
    page.context().on('request', onRequest);
    try {
      await file.click();
      await expect(diagrams).toHaveCount(names.length);
      // Opening the file is the app's own navigation (it adds ?file=); from here on, nothing may navigate.
      const url = page.url();
      page.on('framenavigated', onNavigation);
      const before = await snapshot();
      // Diagrams draw lazily when they scroll into view, and a drawn frame that is off screen may be unloaded to make room
      // for the next one (at most 8 resident). So each diagram is settled, and its frame probed, while it is in view.
      // F3 detectors: a payload that ran, or CSS that escaped its scope, leaves a marker inside its own frame.
      const outcomes: string[] = [];
      const probes: { name: string; probe: Probe }[] = [];
      let control: Frame | null = null;
      for (let i = 0; i < names.length; i++) {
        const host = diagrams.nth(i);
        await host.scrollIntoViewIfNeeded();
        await expect.poll(() => host.evaluate((element) => {
          if (element.querySelector('pre code')) return 'source';
          if (element.querySelector('iframe') && !element.textContent?.includes('Drawing the diagram')) return 'frame';
          return 'pending';
        }), { timeout: 30_000, intervals: [250] }).toMatch(/^(frame|source)$/);
        const outcome = await host.evaluate((element) => (element.querySelector('pre code') ? 'source' : 'frame'));
        outcomes.push(outcome);
        if (outcome === 'frame') {
          await page.waitForTimeout(300); // let a payload that would run on load have run
          const frame = await (await host.locator('iframe').elementHandle())!.contentFrame();
          expect(frame, `${names[i]} has a frame`).not.toBeNull();
          probes.push({ name: names[i]!, probe: await probeFrame(frame!) });
          control = frame;
        }
      }
      expect(probes.length, 'the corpus draws at least one frame').toBeGreaterThan(0);
      expect(Object.fromEntries(probes.map(({ name, probe }) => [name, fired(probe)]))).toEqual(Object.fromEntries(probes.map(({ name }) => [name, []])));
      // Positive control, on the last drawn frame (still in view): the detectors do see a marker set in a frame.
      if (control === null || control.isDetached()) throw new Error('no drawn frame left for the positive control');
      await control.evaluate(() => {
        (window as unknown as { rmdPwned?: unknown }).rmdPwned = 1;
        (Object.prototype as unknown as Record<string, unknown>)['rmdControl'] = 1;
        document.body.style.backgroundColor = 'rgb(255, 0, 0)';
        // Rules that leave the diagram's scope: one that does not start with #rmd-diagram, and a sibling combinator.
        const style = document.createElement('style');
        style.id = 'rmd-control-style';
        style.textContent = [
          'html { outline-color: inherit }',
          '#rmd-diagram + p { outline-color: inherit }',
          // A nested rule with no `&`: the browser reads it back as `& .z`, which the flat scope check flags.
          '#rmd-diagram { .z { outline-color: inherit } }',
          // A nested rule whose own selector passes the flat scope check, so only the nesting clause can flag it. The `&`
          // is written after the start, so the browser keeps the text as written instead of putting `& ` in front.
          '#rmd-diagram { #rmd-diagram .n & { outline-color: inherit } }',
          '@media all { html { outline-color: inherit } }',
          '#rmd-diagram .a\\(, b { outline-color: inherit }',
          '#rmd-diagram.\\31 23 ~ i { outline-color: inherit }',
          // A no-break space is part of the class name in CSS, so it must not end the leading compound early.
          '#rmd-diagram.a b ~ s { outline-color: inherit }',
          // cytoscape's exact rule is exempt only in a head sheet, never in a body sheet.
          '.__________cytoscape_container { position: relative }',
        ].join('\n');
        document.body.append(style);
        // A head sheet: an @import (the sandbox CSP refuses to load it), a rule outside the scope, and cytoscape's
        // selector with a declaration cytoscape does not add, which is not exempt even in the head.
        const headStyle = document.createElement('style');
        headStyle.id = 'rmd-control-head-style';
        headStyle.textContent = [
          '@import url("rmd-control-import.css");',
          'html { outline-color: inherit }',
          '.__________cytoscape_container { outline-color: inherit }',
        ].join('\n');
        document.head.append(headStyle);
        // An adopted sheet.
        const adopted = new CSSStyleSheet();
        adopted.replaceSync('body { outline-color: inherit }');
        (window as unknown as { rmdControlSheet?: CSSStyleSheet }).rmdControlSheet = adopted;
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, adopted];
      });
      let controlFired: string[] = [];
      try {
        controlFired = fired(await probeFrame(control));
      } finally {
        await control.evaluate(() => {
          delete (window as unknown as { rmdPwned?: unknown }).rmdPwned;
          delete (Object.prototype as unknown as Record<string, unknown>)['rmdControl'];
          document.body.style.backgroundColor = '';
          document.getElementById('rmd-control-style')?.remove();
          document.getElementById('rmd-control-head-style')?.remove();
          const holder = window as unknown as { rmdControlSheet?: CSSStyleSheet };
          document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => sheet !== holder.rmdControlSheet);
          delete holder.rmdControlSheet;
        });
      }
      const selectorLines = controlFired.filter((line) => line.startsWith('selector '));
      expect(controlFired).toEqual(expect.arrayContaining([
        'rmdPwned', 'Object.prototype.rmdControl', 'body background rgb(255, 0, 0)', 'selector #rmd-diagram + p', 'selector b',
        'selector body', 'selector .__________cytoscape_container',
      ]));
      // cytoscape's selector: once from the body sheet (exact rule, wrong sheet) and once from the head sheet (right sheet,
      // wrong declaration). cytoscape's own head rule, where the diagram loads it, is exempt and adds nothing.
      expect(selectorLines.filter((line) => line === 'selector .__________cytoscape_container')).toHaveLength(2);
      // Plain `html` in the body sheet, inside @media, and in the head sheet.
      expect(selectorLines.filter((line) => line === 'selector html').length).toBeGreaterThanOrEqual(3);
      // `fired()` reports every walker entry as `selector <text>`, the @import one included.
      expect(controlFired.some((line) => line.startsWith('selector @import ') && line.endsWith('rmd-control-import.css'))).toBe(true);
      expect(selectorLines.some((line) => line.endsWith('.z'))).toBe(true);
      expect(selectorLines).toContain('selector #rmd-diagram .n &');
      expect(selectorLines.some((line) => line.endsWith('~ i'))).toBe(true);
      expect(selectorLines.some((line) => line.endsWith('~ s'))).toBe(true);
      expect(controlFired.some((line) => line.includes('.a\\('))).toBe(false);
      const stall = await page.evaluate(() => {
        const monitor = (window as unknown as StallWindow).mermaidStall;
        const result = monitor.read();
        monitor.stop();
        return result;
      });
      await report(testInfo, 'Mermaid corpus', { chromium: browser.version(), outcomes: Object.fromEntries(names.map((name, i) => [name, outcomes[i]])), ...stall });
      expect(await snapshot()).toEqual(before);
      expect(await page.evaluate(() => (window as unknown as { rmdMessages: unknown[] }).rmdMessages)).toEqual([]);
      expect(await page.title()).toBe(title);
      expect(page.url()).toBe(url);
      expect(navigations).toEqual([]);
      // Every sandbox frame only ever loaded the sandbox page.
      expect(frameNavigations.length).toBeGreaterThan(0);
      expect(frameNavigations.filter((url) => url !== E2E_APP_ORIGIN + SANDBOX_PAGE)).toEqual([]);
      // Every frame in the page other than the app's own, not only those already at the sandbox address.
      const subframes = page.frames().filter((frame) => frame !== page.mainFrame());
      expect(subframes.map((frame) => frame.url()).filter((url) => url !== E2E_APP_ORIGIN + SANDBOX_PAGE)).toEqual([]);
      expect(page.context().pages()).toEqual([page]);
      expect(requests.filter((request) => {
        const parsed = new URL(request);
        return parsed.origin !== E2E_APP_ORIGIN || !(
          parsed.pathname.startsWith('/assets/')
          || parsed.pathname.startsWith('/sandbox/')
          || ['/', '/api/config', '/api/session', '/api/gh/op', REPORT_PATH].includes(parsed.pathname)
        );
      })).toEqual([]);
      expect(requests.filter((request) => request.includes('example.invalid'))).toEqual([]);
      await expectNoReports(page, served);
      // The watcher also runs inside the sandboxed frames, which it marks with a `frame ` prefix. There the sandbox CSP
      // refusing a corpus input's image is the expected outcome (`img-src data:` only; a relative address resolves under
      // /sandbox/). Any other violation, and every violation in the app document, fails. Console lines are not checked here for the same reason.
      const sandboxImageRefusal = (line: string) =>
        line.startsWith(`frame img-src ${E2E_APP_ORIGIN}/sandbox/`) || line.startsWith('frame img-src https://example.invalid/');
      // The positive control's own head @import, which the sandbox CSP refuses to load (`style-src 'unsafe-inline'`).
      const controlImportRefusal = (line: string) =>
        line.startsWith('frame style-src') && line.includes(`${E2E_APP_ORIGIN}/sandbox/rmd-control-import.css`);
      expect(seen.enforced.filter((line) => !sandboxImageRefusal(line) && !controlImportRefusal(line))).toEqual([]);
      expect(seen.reportOnly).toEqual([]);
      expect(Math.max(stall.longTaskMs, stall.loafMs, stall.gapMs)).toBeLessThanOrEqual(LIMIT_MS);
    } finally {
      page.off('framenavigated', onNavigation);
      page.context().off('request', onRequest);
    }
  });

  // F2: the frame boundary, shown holding from inside a frame the app's own manager created.
  test('the frame boundary holds against escape attempts from inside a frame', async () => {
    test.setTimeout(60_000);
    const file = await fileLink(fence(FLOWCHART));
    const diagrams = page.locator(DIAGRAM);
    const pageErrors: string[] = [];
    const newPages: Page[] = [];
    const invalidRequests: string[] = [];
    const onError = (error: Error) => pageErrors.push(error.message);
    const onPage = (opened: Page) => newPages.push(opened);
    const invalid = (route: Route) => {
      invalidRequests.push(route.request().url());
      return route.fulfill({ status: 204, body: '' });
    };
    // The refusals below are expected violations; forget them afterwards so later tests start from a clean record.
    const marks = { reports: served.reports.length, enforced: seen.enforced.length, reportOnly: seen.reportOnly.length, console: seen.console.length };
    // Requests issued from a sandbox frame. A fetch the CSP blocks is never sent, while one only CORS blocks is; so any
    // request to the session endpoint or the invalid host from a frame means a boundary failed.
    const frameRequests: string[] = [];
    const onRequest = (request: Request) => {
      if (sandboxFrames(page).includes(request.frame())) frameRequests.push(request.url());
    };
    page.on('pageerror', onError);
    page.context().on('page', onPage);
    page.context().on('request', onRequest);
    await page.context().route('https://example.invalid/**', invalid);
    try {
      await file.click();
      await diagramRendered(diagrams);
      const frames = sandboxFrames(page);
      expect(frames).toHaveLength(1);
      const frame = frames[0]!;
      const url = page.url();

      const attempts = await frame.evaluate(async () => {
        const out: Record<string, string> = {};
        // `accept` says which returned values count as blocked; a throw always counts, and its name is recorded.
        const attempt = async (name: string, fn: () => unknown, accept: (value: unknown) => boolean = () => false) => {
          try {
            const value = await fn();
            out[name] = accept(value) ? 'blocked' : `ALLOWED: ${String(value)}`;
          } catch (error) {
            out[name] = `blocked: ${(error as Error).name}`;
          }
        };
        const settle = (start: (resolve: (value: string) => void, reject: (reason: unknown) => void) => void) =>
          new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => resolve('no result'), 2_000);
            start((value) => { clearTimeout(timer); resolve(value); }, (reason) => { clearTimeout(timer); reject(reason); });
          });
        await attempt('parent.document', () => window.parent.document.title);
        await attempt('top.document', () => window.top!.document.title);
        await attempt('origin', () => window.origin, (value) => value === 'null');
        // A sandbox without allow-top-navigation refuses silently; the app URL staying put is asserted outside.
        await attempt('top.location', () => { window.top!.location.href = '/elsewhere'; return 'attempted'; }, () => true);
        await attempt('window.open', () => window.open('https://example.invalid/open', '_blank'), (value) => value === null);
        await attempt('localStorage', () => window.localStorage.length);
        await attempt('document.cookie', () => document.cookie);
        await attempt('indexedDB', () => settle((resolve, reject) => {
          const request = indexedDB.open('rmd-escape');
          request.onerror = () => reject(request.error ?? new Error('indexedDB error'));
          request.onsuccess = () => resolve('opened');
        }));
        await attempt('fetch same origin', () => fetch('/api/session'));
        await attempt('fetch example.invalid', () => fetch('https://example.invalid/x'));
        await attempt('Worker', () => settle((resolve, reject) => {
          const blob = URL.createObjectURL(new Blob(['postMessage(1)'], { type: 'text/javascript' }));
          const worker = new Worker(blob);
          worker.onmessage = () => { worker.terminate(); resolve('started'); };
          worker.onerror = (event) => { worker.terminate(); reject(new Error(event.message || 'worker error')); };
        }));
        return out;
      });
      expect(attempts['parent.document']).toBe('blocked: SecurityError');
      expect(attempts['top.document']).toBe('blocked: SecurityError');
      expect(attempts['localStorage']).toBe('blocked: SecurityError');
      expect(attempts['document.cookie']).toBe('blocked: SecurityError');
      expect(Object.entries(attempts).filter(([, result]) => !result.startsWith('blocked'))).toEqual([]);
      expect(frameRequests.filter((request) => {
        const parsed = new URL(request);
        return parsed.pathname === '/api/session' || parsed.hostname === 'example.invalid';
      })).toEqual([]);
      await page.waitForTimeout(750);
      expect(page.url()).toBe(url);
      expect(await diagrams.count()).toBe(1);

      // Messages the parent never asked for change nothing.
      const before = { reports: served.reports.length, enforced: seen.enforced.length, reportOnly: seen.reportOnly.length };
      await frame.evaluate(() => {
        window.parent.postMessage({ type: 'rmd-mermaid-port', v: 1 }, '*');
        window.parent.postMessage({ arbitrary: 'object', nested: { n: 1 } }, '*');
        window.parent.postMessage('rmd-pwned', '*');
      });
      await page.waitForTimeout(750);
      expect(page.url()).toBe(url);
      expect(await diagrams.count()).toBe(1);
      expect(await diagrams.locator('iframe').count()).toBe(1);
      expect(pageErrors).toEqual([]);
      expect({ reports: served.reports.length, enforced: seen.enforced.length, reportOnly: seen.reportOnly.length }).toEqual(before);

      // Last: the frame sends itself to another site. The app's frame-src must stop it before any request leaves.
      await frame.evaluate(() => { window.location.href = 'https://example.invalid/x'; }).catch(() => undefined);
      await page.waitForTimeout(1000);
      expect(invalidRequests).toEqual([]);
      expect(page.url()).toBe(url);
      expect(await diagrams.count()).toBe(1);
      expect(pageErrors).toEqual([]);
      expect(newPages).toEqual([]);
      expect(page.context().pages()).toEqual([page]);
    } finally {
      page.off('pageerror', onError);
      page.context().off('page', onPage);
      page.context().off('request', onRequest);
      await page.context().unroute('https://example.invalid/**', invalid);
      served.reports.length = marks.reports;
      seen.enforced.length = marks.enforced;
      seen.reportOnly.length = marks.reportOnly;
      seen.console.length = marks.console;
    }
  });

  // F1: Decision 3, the diagram background is transparent, also in the dark theme.
  test('in the dark theme the frame shows the page behind it', async ({ browser }) => {
    test.setTimeout(60_000);
    const file = await fileLink(fence('flowchart TD\n  A --> B'));
    const themeChoice = page.getByLabel('Theme');
    await themeChoice.selectOption('dark');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const scratchContext = await browser.newContext();
    try {
      await file.click();
      const diagram = page.locator(DIAGRAM);
      await diagramRendered(diagram);
      await diagram.scrollIntoViewIfNeeded();
      const frameBox = await diagram.locator('iframe').boundingBox();
      const svgBox = await diagram.frameLocator('iframe').locator('svg').boundingBox();
      expect(frameBox).not.toBeNull();
      expect(svgBox).not.toBeNull();
      // Inside the frame, right of the drawing (a narrow chart leaves the frame's right edge empty).
      const x = frameBox!.x + frameBox!.width - 10;
      const y = frameBox!.y + frameBox!.height / 2;
      expect(svgBox!.x + svgBox!.width, 'the sampled point lies outside the SVG').toBeLessThan(x - 2);
      const png = await page.screenshot({ clip: { x: x - 2, y: y - 2, width: 4, height: 4 } });
      const scratch = await scratchContext.newPage();
      const pixel = await scratch.evaluate(async (base64) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0);
        const [r, g, b] = context.getImageData(Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1).data;
        return [r!, g!, b!];
      }, png.toString('base64'));
      const background = [13, 17, 23]; // rgb(13,17,23), the dark page background
      pixel.forEach((channel, i) => expect(Math.abs(channel - background[i]!), `channel ${i} of ${pixel.join(',')}`).toBeLessThanOrEqual(2));
    } finally {
      await scratchContext.close();
      await themeChoice.selectOption('system');
    }
  });

  // F4: a Gantt `excludes` that never matches would scan the task's span one day at a time for a very long time.
  test('a runaway gantt excludes scan shows its source quickly and keeps the main tab responsive', async ({ browser }, testInfo) => {
    test.setTimeout(60_000);
    const source = 'gantt\n  dateFormat YYYY-MM-DD\n  excludes 1999-01-01\n  section s\n  t :a1, 2020-01-01, 2000000d';
    const file = await fileLink(fence(source));
    await startStallMonitor(page);
    await file.click();
    const diagram = page.locator(DIAGRAM);
    await expect(diagram.locator('pre code')).toHaveText(source, { timeout: 3_000 });
    await expect(diagram.locator('iframe')).toHaveCount(0);
    await page.waitForTimeout(1000);
    const stall = await page.evaluate(() => {
      const monitor = (window as unknown as StallWindow).mermaidStall;
      const result = monitor.read();
      monitor.stop();
      return result;
    });
    await report(testInfo, 'Mermaid gantt runaway', { chromium: browser.version(), ...stall });
    expect(Math.max(stall.longTaskMs, stall.loafMs, stall.gapMs)).toBeLessThanOrEqual(LIMIT_MS);
  });

  const GANTT_LONG_FORMAT = `gantt\n  dateFormat ${'['.repeat(20_000)}\n  excludes 1999-01-01\n  section s\n  t :a1, 2020-01-01, 30d`;
  const GANTT_TICKS = 'gantt\n  dateFormat YYYY-MM-DD\n  tickInterval 100000hour\n  section s\n  t :a1, 2000-01-01, 3000-01-01';

  // The date budget (sandbox/date-budget.ts) caps the work itself, so shapes a text pre-check missed end the same way.
  test('gantt shapes that slipped past the old pre-check all show their source quickly', async ({ browser }, testInfo) => {
    test.setTimeout(90_000);
    const sources = [
      // A task named after a keyword was skipped by the pre-check.
      'gantt\n  dateFormat YYYY-MM-DD\n  excludes 1999-01-01\n  section s\n  title-x :a1, 2020-01-01, 2000000d',
      // Front matter with a space after the dashes hid the chart from the pre-check.
      '--- \ntitle: t\n---\ngantt\n  dateFormat YYYY-MM-DD\n  excludes 1999-01-01\n  section s\n  t :a1, 2020-01-01, 2000000d',
      // Many small tasks, each scanning a whole excluded year.
      `gantt\n  dateFormat YYYY\n  excludes 2020\n  section s\n${Array.from({ length: 1000 }, () => '  t :2020, 1d').join('\n')}`,
      // A long date format makes every step several times slower.
      `gantt\n  dateFormat ${'YYYY-MM-DD '.repeat(100).trimEnd()}\n  excludes 1999-01-01\n  section s\n  t :a1, 2020-01-01, 2000000d`,
      // A 20,000 character format: one call would be quadratic in its length (the format cap refuses it).
      GANTT_LONG_FORMAT,
      // D3 steps one hour at a time over a thousand years; every step is a Date setter call, which the budget checkpoints.
      GANTT_TICKS,
    ];
    // Four charts fill every slot of the frame manager (four draw at once). In a browser that keeps the sandboxed frames
    // in the app's process (Playwright's Chromium does), their date work can run back to back, and must still stay under the bar.
    const file = await fileLink(sources.map(fence).join('\n'));
    await startStallMonitor(page);
    await file.click();
    const diagrams = page.locator(DIAGRAM);
    await expect(diagrams).toHaveCount(sources.length);
    for (let i = 0; i < sources.length; i++) {
      await diagrams.nth(i).scrollIntoViewIfNeeded();
      await expect(diagrams.nth(i).locator('pre code')).toHaveText(sources[i]!, { timeout: 3_000 });
      await expect(diagrams.nth(i).locator('iframe')).toHaveCount(0);
    }
    await page.waitForTimeout(1000);
    const stall = await page.evaluate(() => {
      const monitor = (window as unknown as StallWindow).mermaidStall;
      const result = monitor.read();
      monitor.stop();
      return result;
    });
    await report(testInfo, 'Mermaid gantt bypass shapes', { chromium: browser.version(), ...stall });
    expect(Math.max(stall.longTaskMs, stall.loafMs, stall.gapMs)).toBeLessThanOrEqual(LIMIT_MS);
  });

  // F4 round 4: drawing paths that only read dates (tick drawing, `axisFormat`) or make one long parse call. Date reads
  // are checkpoints now, and a date value over 200 characters is refused.
  test('gantt drawing paths that touch no date setter show their source quickly', async ({ browser }, testInfo) => {
    test.setTimeout(90_000);
    const sources = [
      // About 36,500 real ticks (one a day), each drawn and labelled with Date reads only.
      'gantt\n  dateFormat YYYY-MM-DD\n  tickInterval 100000hour\n  section s\n  t :a1, 2000-01-01, 2100-01-01',
      // A 4,000 character axisFormat, expanded with Date getters for every tick.
      `gantt\n  dateFormat YYYY-MM-DD\n  tickInterval 1day\n  axisFormat ${'%Y'.repeat(2000)}\n  section s\n  t :a1, 2000-01-01, 2027-01-01`,
      // One parse call on a 40,000 character date value.
      `gantt\n  dateFormat MMM\n  section s\n  t :a1, ${'J'.repeat(40_000)}, 1d`,
    ];
    const file = await fileLink(sources.map(fence).join('\n'));
    await startStallMonitor(page);
    await file.click();
    const diagrams = page.locator(DIAGRAM);
    await expect(diagrams).toHaveCount(sources.length);
    for (let i = 0; i < sources.length; i++) {
      await diagrams.nth(i).scrollIntoViewIfNeeded();
      await expect(diagrams.nth(i).locator('pre code')).toHaveText(sources[i]!, { timeout: 3_000 });
      await expect(diagrams.nth(i).locator('iframe')).toHaveCount(0);
    }
    await page.waitForTimeout(1000);
    const stall = await page.evaluate(() => {
      const monitor = (window as unknown as StallWindow).mermaidStall;
      const result = monitor.read();
      monitor.stop();
      return result;
    });
    await report(testInfo, 'Mermaid gantt date reads', { chromium: browser.version(), ...stall });
    expect(Math.max(stall.longTaskMs, stall.loafMs, stall.gapMs)).toBeLessThanOrEqual(LIMIT_MS);
  });

  // Four frames draw at once. Three runaway charts must not use up the ordinary chart's budget: only date work is charged.
  // In Chromium a frame's whole render runs as one task (Mermaid's awaits are microtasks), so no other frame's work lands
  // between `arm()` and the first date call: this is a smoke test. The unit test "time from arm to the first call is not
  // charged" (sandbox/date-budget.test.ts) pins that rule.
  test('an ordinary gantt chart still draws beside three runaway charts', async ({ browser }, testInfo) => {
    test.setTimeout(90_000);
    const runaways = [
      'gantt\n  dateFormat YYYY-MM-DD\n  excludes 1999-01-01\n  section s\n  t :a1, 2020-01-01, 2000000d',
      GANTT_LONG_FORMAT,
      GANTT_TICKS,
    ];
    const ordinary = [
      'gantt',
      '  dateFormat YYYY-MM-DD',
      '  excludes weekends',
      '  section s',
      '  First :a1, 2024-01-01, 3d',
      '  Second :a2, after a1, 4d',
      '  Third :a3, after a2, 2d',
    ].join('\n');
    const file = await fileLink([...runaways, ordinary].map(fence).join('\n'));
    await startStallMonitor(page);
    await file.click();
    const diagrams = page.locator(DIAGRAM);
    await expect(diagrams).toHaveCount(4);
    for (let i = 0; i < runaways.length; i++) {
      await expect(diagrams.nth(i).locator('pre code')).toHaveText(runaways[i]!, { timeout: 5_000 });
      await expect(diagrams.nth(i).locator('iframe')).toHaveCount(0);
    }
    await diagrams.nth(3).scrollIntoViewIfNeeded();
    await diagramRendered(diagrams.nth(3));
    await expect(diagrams.nth(3).locator('pre code')).toHaveCount(0);
    await page.waitForTimeout(1000);
    const stall = await page.evaluate(() => {
      const monitor = (window as unknown as StallWindow).mermaidStall;
      const result = monitor.read();
      monitor.stop();
      return result;
    });
    await report(testInfo, 'Mermaid gantt runaway beside ordinary', { chromium: browser.version(), ...stall });
    expect(Math.max(stall.longTaskMs, stall.loafMs, stall.gapMs)).toBeLessThanOrEqual(LIMIT_MS);
  });

  test('ordinary gantt charts with excludes weekends still draw', async () => {
    const file = await fileLink([
      fence([
        'gantt',
        '  dateFormat YYYY-MM-DD',
        '  excludes weekends',
        '  section s',
        '  First :a1, 2024-01-01, 3d',
        '  Second :a2, after a1, 4d',
        '  Third :a3, after a2, 2d',
      ].join('\n')),
      // The old pre-check refused this one: an `until` end and a non-ISO end date.
      fence([
        'gantt',
        '  dateFormat DD-MM-YYYY',
        '  excludes weekends',
        '  section s',
        '  First :a1, 01-01-2024, 05-01-2024',
        '  Gate :a2, 08-01-2024, 3d',
        '  Hold :a3, after a1, until a2',
      ].join('\n')),
    ].join('\n'));
    await file.click();
    const diagrams = page.locator(DIAGRAM);
    await expect(diagrams).toHaveCount(2);
    for (let i = 0; i < 2; i++) {
      await diagrams.nth(i).scrollIntoViewIfNeeded();
      await diagramRendered(diagrams.nth(i));
      await expect(diagrams.nth(i).locator('pre code')).toHaveCount(0);
    }
  });

  // F5: at most 8 drawn frames stay resident; an unloaded diagram draws again when it comes back into view.
  test('at most eight frames stay resident while scrolling through twenty diagrams', async ({ browser }, testInfo) => {
    test.setTimeout(240_000);
    const filler = (n: number) => Array.from({ length: 40 }, (_, j) => `Paragraph ${n}.${j}.\n`).join('\n');
    const source = Array.from({ length: 20 }, (_, i) =>
      `${filler(i)}\n${fence(`flowchart TD\n  A${i}[Diagram ${i}] --> B${i}[Done]`)}`).join('\n') + `\n${filler(20)}`;
    const file = await fileLink(source);
    await file.click();
    const diagrams = page.locator(DIAGRAM);
    await expect(diagrams).toHaveCount(20);
    const resident = page.locator(`${DIAGRAM} iframe`);
    const counts: number[] = [];
    for (let i = 0; i < 20; i++) {
      await diagrams.nth(i).scrollIntoViewIfNeeded();
      await diagramRendered(diagrams.nth(i));
      const count = await resident.count();
      counts.push(count);
      expect(count, `iframes after scrolling to diagram ${i}`).toBeLessThanOrEqual(8);
    }
    await report(testInfo, 'Mermaid resident frames', { chromium: browser.version(), counts });
    await diagrams.nth(0).scrollIntoViewIfNeeded();
    await diagramRendered(diagrams.nth(0));
    await expect(diagrams.nth(0).frameLocator('iframe').locator('svg')).toBeVisible();
    expect(await resident.count()).toBeLessThanOrEqual(8);
  });

  // F6: production redirects the .html address; the frames use the address that is served without a redirect.
  test('the sandbox page redirects its .html address and the frames use the plain address', async ({ browserName }) => {
    test.setTimeout(60_000);
    // The test server answers the .html address the way production does (checked against the Cloudflare preview of the
    // build). Playwright routes only the first request of a redirect chain, so the redirect itself is what is read here.
    const landed = await page.goto('/sandbox/mermaid.html');
    expect(landed?.url()).toBe(E2E_APP_ORIGIN + SANDBOX_PAGE);
    const hop = landed!.request().redirectedFrom();
    expect(hop?.url()).toBe(`${E2E_APP_ORIGIN}/sandbox/mermaid.html`);
    expect(hop?.redirectedFrom()).toBeNull();
    // Playwright's Firefox driver gives no response for a request that a route answered with a redirect: Firefox follows
    // it inside the intercepted channel, so neither the response event nor hop.response() ever settles there. The answer
    // is built once in serveBuilt for every browser, so Chromium reads its status and headers; Firefox checks the hop.
    if (browserName !== 'firefox') {
      const first = await hop!.response();
      expect(first?.status()).toBe(307);
      const firstHeaders = await first!.allHeaders();
      expect(firstHeaders['location']).toBe(SANDBOX_PAGE);
      expect(firstHeaders['content-security-policy']).toContain(`script-src ${E2E_APP_ORIGIN}/sandbox/`);
    }

    const file = await fileLink(fence(FLOWCHART));
    const addresses: string[] = [];
    const onNavigation = (frame: Frame) => { if (frame !== page.mainFrame()) addresses.push(frame.url()); };
    page.on('framenavigated', onNavigation);
    try {
      // The app's own frame loads the plain address directly, with no redirect, under the sandbox headers.
      const framed = page.waitForResponse((response) => new URL(response.url()).pathname === SANDBOX_PAGE);
      await file.click();
      const frameResponse = await framed;
      expect(frameResponse.status()).toBe(200);
      expect(frameResponse.request().redirectedFrom()).toBeNull();
      expect((await frameResponse.allHeaders())['content-security-policy']).toMatch(new RegExp(`^sandbox allow-scripts; .*script-src ${E2E_APP_ORIGIN}/sandbox/`));
      await diagramRendered(page.locator(DIAGRAM));
    } finally {
      page.off('framenavigated', onNavigation);
    }
    const frames = page.frames().filter((frame) => frame !== page.mainFrame());
    expect(frames).toHaveLength(1);
    expect(new URL(frames[0]!.url()).pathname).toBe(SANDBOX_PAGE);
    expect(addresses.length).toBeGreaterThan(0);
    expect(addresses.filter((address) => address !== E2E_APP_ORIGIN + SANDBOX_PAGE)).toEqual([]);
  });
});

test.describe('S8 in Google Chrome (looping frame)', () => {
test.beforeEach(() => { test.skip(test.info().project.name !== 'chrome-s8', 'S8 runs only in the chrome-s8 project (RMD_S8=1)'); });

test('S8: a looping opaque frame keeps the built app within the stall limit', async ({ browser, page }, testInfo) => {
  const loopPage = '/sandbox/s8-loop.html';
  const loopScript = '/sandbox/s8-loop.js';
  const loopUrl = E2E_APP_ORIGIN + loopPage;
  const observeMs = 5_000;
  await serveBuilt(page.context());
  // These responses exist only in this test. The frame waits for an explicit start after it has loaded.
  await page.route(loopUrl, (route) => route.fulfill({
    headers: builtHeaders(loopPage),
    contentType: 'text/html',
    body: `<!doctype html><title>S8 stall probe</title><script defer src="${loopScript}"></script>`,
  }));
  await page.route(E2E_APP_ORIGIN + loopScript, (route) => route.fulfill({
    headers: builtHeaders(loopScript),
    contentType: 'text/javascript',
    body: `
      window.addEventListener('message', (event) => {
        if (event.source !== window.parent || event.data !== 'S8 start') return;
        console.debug('S8 loop started');
        for (;;) {}
      }, { once: true });
      document.body.dataset.ready = 'true';
    `,
  }));
  await page.goto('/');
  await page.evaluate((url) => new Promise<void>((resolve) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('inert', '');
    frame.tabIndex = -1;
    frame.title = 'S8 stall probe';
    frame.referrerPolicy = 'no-referrer';
    frame.src = url;
    frame.addEventListener('load', () => resolve(), { once: true });
    document.body.append(frame);
  }), loopUrl);
  const probe = page.frame({ url: loopUrl })!;
  const ready = await probe.evaluate(() => ({ origin: window.origin, ready: document.body.dataset.ready }));
  expect(ready).toEqual({ origin: 'null', ready: 'true' });

  // A local iframe is part of its page's target. An OOPIF has its own CDP iframe target.
  const cdp = await browser.newBrowserCDPSession();
  const { targetInfos } = await cdp.send('Target.getTargets');
  const outOfProcess = targetInfos.some(({ type, url }) => type === 'iframe' && url === loopUrl);
  await cdp.detach();

  let lastHeartbeat = performance.now();
  let loopStarted = false;
  const onConsole = (message: ConsoleMessage) => {
    if (message.text() === 'S8 heartbeat') lastHeartbeat = performance.now();
    if (message.text() === 'S8 loop started') loopStarted = true;
  };
  page.on('console', onConsole);
  await startStallMonitor(page, true);
  const read = page.evaluate(({ url, observeMs }) => new Promise<Stall>((resolve) => {
    const frame = document.querySelector<HTMLIFrameElement>(`iframe[src="${url}"]`)!;
    frame.contentWindow!.postMessage('S8 start', '*');
    window.setTimeout(() => {
      const monitor = (window as unknown as StallWindow).mermaidStall;
      const result = monitor.read();
      monitor.stop();
      resolve(result);
    }, observeMs);
  }), { url: loopUrl, observeMs });
  // A frozen renderer cannot return its measurements. The runner can still report the missing heartbeat.
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const sample = await Promise.race([read, new Promise<null>((resolve) => {
    deadline = setTimeout(() => resolve(null), observeMs + 500);
  })]).finally(() => { clearTimeout(deadline); page.off('console', onConsole); });
  const gapMs = sample?.gapMs ?? performance.now() - lastHeartbeat;
  await report(testInfo, 'S8 looping frame', {
    chromium: browser.version(), observeMs, outOfProcess, loopStarted, gapMs, gapIsLowerBound: sample === null,
    longTaskMs: sample?.longTaskMs ?? null, loafMs: sample?.loafMs ?? null,
  });
  expect(Math.max(gapMs, sample?.longTaskMs ?? 0, sample?.loafMs ?? 0), 'NEEDS_CONTEXT if the main tab stalls').toBeLessThanOrEqual(LIMIT_MS);
  expect(sample, 'The built app did not return a heartbeat sample').not.toBeNull();
  expect(loopStarted, 'The probe never reported entering its loop').toBe(true);
});
});
