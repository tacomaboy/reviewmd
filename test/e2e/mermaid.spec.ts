/// <reference lib="dom" />
import { expect, test, type ConsoleMessage, type Frame, type Locator, type Page, type Request, type Response, type Route, type TestInfo } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { builtHeaders, expectNoReports, REPORT_PATH, serveBuilt, serveFileText, signIn, watch } from './built-app';
import { E2E_APP_ORIGIN } from './origins';

const CORPUS = join(process.cwd(), 'test', 'corpus', 'xss');
const SANDBOX_PAGE = '/sandbox/mermaid.html';
const SANDBOX_SCRIPT = '/sandbox/mermaid-sandbox.js';
const LIMIT_MS = 1500;
const LIST = '/#/acme/docs/pull/1';
const FLOWCHART = 'flowchart TD\n  A[Start] --> B[Finish]';
const DIAGRAM = '[data-node="mermaid"]';
const fence = (source: string) => `\`\`\`mermaid\n${source}\n\`\`\`\n`;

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

test('the sandbox response makes the frame opaque and blocks Worker scripts', async ({ page }) => {
  const source = "postMessage('started')";
  await serveBuilt(page.context());
  await page.route(`${E2E_APP_ORIGIN}/__mermaid-probe`, (route) => route.fulfill({
    headers: builtHeaders(),
    contentType: 'text/html',
    // Exercise the response's sandbox directive on its own.
    body: '<!doctype html><iframe src="/sandbox/mermaid.html"></iframe>',
  }));
  await page.route(`${E2E_APP_ORIGIN}/sandbox/worker-probe.js`, (route) => route.fulfill({
    headers: builtHeaders('/sandbox/worker-probe.js'),
    contentType: 'text/javascript',
    body: source,
  }));
  await page.goto('/__mermaid-probe');
  const frame = page.frame({ url: `${E2E_APP_ORIGIN}/sandbox/mermaid.html` });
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
      const isolation = await sandbox.evaluate(() => {
        try {
          void window.parent.document;
          return { origin: window.origin, parentAccess: 'allowed' };
        } catch (error) {
          return { origin: window.origin, parentAccess: (error as Error).name };
        }
      });
      origin = isolation.origin;
      await expectNoReports(page, served);
      expect(seen.enforced).toEqual([]);
      expect(seen.reportOnly).toEqual([]);
      expect(seen.console).toEqual([]);
      expect(csp).toContain(`script-src ${E2E_APP_ORIGIN}/sandbox/`);
      expect(scriptStatus).toBe(200);
      expect(isolation).toEqual({ origin: 'null', parentAccess: 'SecurityError' });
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
    const onRequest = (request: Request) => requests.push(request.url());
    const onNavigation = (frame: Frame) => { if (frame === page.mainFrame()) navigations.push(frame.url()); };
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
      // Diagrams draw lazily when they scroll into view.
      for (let i = 0; i < names.length; i++) await diagrams.nth(i).scrollIntoViewIfNeeded();
      await expect.poll(async () => diagrams.evaluateAll((hosts) => hosts.map((host) => {
        if (host.querySelector('pre code')) return 'source';
        if (host.querySelector('iframe') && !host.textContent?.includes('Drawing the diagram')) return 'frame';
        return 'pending';
      })), { timeout: 120_000, intervals: [500] }).toEqual(names.map(() => expect.stringMatching(/^(frame|source)$/)));
      const outcomes = await diagrams.evaluateAll((hosts) => hosts.map((host) => (host.querySelector('pre code') ? 'source' : 'frame')));
      await page.waitForTimeout(1000);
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
      // The watcher also runs inside the sandboxed frames. There the sandbox CSP refusing a corpus input's image is
      // the expected outcome (`img-src data:` only; a relative address resolves under /sandbox/). Any other
      // violation, and every violation in the app document, fails. Console lines are not checked here for the same reason.
      const sandboxImageRefusal = (line: string) =>
        line.startsWith(`img-src ${E2E_APP_ORIGIN}/sandbox/`) || line.startsWith('img-src https://example.invalid/');
      expect(seen.enforced.filter((line) => !sandboxImageRefusal(line))).toEqual([]);
      expect(seen.reportOnly).toEqual([]);
      expect(Math.max(stall.longTaskMs, stall.loafMs, stall.gapMs)).toBeLessThanOrEqual(LIMIT_MS);
    } finally {
      page.off('framenavigated', onNavigation);
      page.context().off('request', onRequest);
    }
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
