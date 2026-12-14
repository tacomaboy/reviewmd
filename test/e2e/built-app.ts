/// <reference lib="dom" />
import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, sep } from 'node:path';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './origins';

// The dev server ignores _headers, and its unbundled scripts and injected styles could never satisfy the real policy
// (script-src is the /assets/ folder). So specs that need the real CSP serve the built app (global-setup.ts builds it with
// the e2e origins) from the app's own address with the headers the build wrote (public/_headers.template). Only /api/*
// goes on to the dev server's Worker, which talks to the mock GitHub.
export const CLIENT = join(process.cwd(), 'dist', 'client');
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.map': 'application/json' };

/** Test server only (never in _headers.template): every CSP the built app is served with also reports here. */
export const REPORT_PATH = '/__csp-report';

export function builtHeaders(pathname = '/', dir = CLIENT): Record<string, string> {
  const lines = readFileSync(join(dir, '_headers'), 'utf8').split('\n');
  const out: Record<string, string> = {};
  let applies = false;
  for (const line of lines) {
    if (line.startsWith('/')) {
      const path = line.trim();
      applies = path.endsWith('*') ? pathname.startsWith(path.slice(0, -1)) : pathname === path;
      continue;
    }
    if (!applies) continue;
    const removal = /^\s+!\s+([A-Za-z-]+)\s*$/.exec(line);
    if (removal) delete out[removal[1]!.toLowerCase()];
    const m = /^\s+([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (m) out[m[1]!.toLowerCase()] = m[2]!.trim();
  }
  return out;
}

export type Served = { reports: string[]; requests: string[] };

/** Chrome batches report-to delivery and ignores report-uri alongside it. Test policies report directly to the collector. */
export function reportingHeaders(): Record<string, string> {
  const headers = builtHeaders();
  delete headers['reporting-endpoints'];
  for (const name of ['content-security-policy', 'content-security-policy-report-only']) {
    const policy = headers[name];
    expect(policy, name).toBeTruthy();
    const directives = policy!.split(';').map((directive) => directive.trim())
      .filter((directive) => directive && !/^report-(to|uri)(\s|$)/i.test(directive));
    headers[name] = [...directives, `report-uri ${REPORT_PATH}`].join('; ');
  }
  return headers;
}

/**
 * Serves dist/client at the app origin with the built headers, each CSP header given a report-uri, so violations raised
 * anywhere the policy applies (the page, and the parse Worker, whose script is served with the same headers) are
 * collected in `reports` (sweep S17b: the page's securitypolicyviolation listener never sees the Worker's).
 */
export async function serveBuilt(context: BrowserContext, { enforceTrustedTypes = false } = {}): Promise<Served> {
  const served: Served = { reports: [], requests: [] };
  collectUnroutedReports(context, E2E_APP_ORIGIN, served);
  const headers = reportingHeaders();
  const sandboxHeaders = builtHeaders('/sandbox/mermaid');
  if (enforceTrustedTypes) {
    // Preserve both generated policies and also enforce the Trusted Types directives in this test context.
    expect(headers['content-security-policy-report-only']).toContain("require-trusted-types-for 'script'");
    headers['content-security-policy'] += `, ${headers['content-security-policy-report-only']}`;
  }
  await context.route((u) => u.origin === E2E_APP_ORIGIN && !u.pathname.startsWith('/api/'), async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === REPORT_PATH) {
      await collectReport(route, served);
      return;
    }
    served.requests.push(pathname);
    // Cloudflare's HTML handling: /sandbox/mermaid serves mermaid.html, and the .html address redirects to it (307).
    if (pathname === '/sandbox/mermaid.html') {
      await route.fulfill({ status: 307, body: '', headers: { ...sandboxHeaders, location: '/sandbox/mermaid' } });
      return;
    }
    let file = join(CLIENT, pathname === '/' ? 'index.html' : pathname === '/sandbox/mermaid' ? '/sandbox/mermaid.html' : pathname);
    if (!file.startsWith(CLIENT) || !existsSync(file)) file = join(CLIENT, 'index.html'); // single-page fallback
    const responseHeaders = pathname.startsWith('/sandbox/') ? sandboxHeaders : headers;
    await route.fulfill({ status: 200, body: readFileSync(file), headers: { ...responseHeaders, 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' } });
  });
  return served;
}

async function collectReport(route: Route, served: Served): Promise<void> {
  served.reports.push(reportText(route.request().postData() ?? ''));
  await route.fulfill({ status: 204, body: '' });
}

/**
 * Firefox posts CSP reports with LOAD_BYPASS_SERVICE_WORKER (nsCSPContext::SendReportsToURIs), and Playwright's Firefox
 * intercepts requests only through the service-worker hook, which such a request skips: no route ever sees a Firefox
 * report, and it goes on to the dev server. Its request event still carries the body, so in Firefox (only, so nothing is
 * counted twice) the collector reads reports there.
 */
function collectUnroutedReports(context: BrowserContext, origin: string, served: Served): void {
  if (context.browser()?.browserType().name() !== 'firefox') return;
  context.on('request', (request) => {
    const { origin: from, pathname } = new URL(request.url());
    if (from === origin && pathname === REPORT_PATH) served.reports.push(reportText(request.postData() ?? ''));
  });
}

function reportText(body: string): string {
  try {
    const r = (JSON.parse(body) as { 'csp-report'?: Record<string, unknown> })['csp-report'] ?? {};
    return `${String(r['disposition'])} ${String(r['violated-directive'] ?? r['effective-directive'])} ${String(r['blocked-uri'])} ${String(r['source-file'])}:${String(r['line-number'])}`;
  } catch {
    return body; // keep the raw body
  }
}

export const VAULT_DIST = join(process.cwd(), 'dist', 'vault');

/**
 * F-54: serves dist/vault (global-setup.ts builds it with the e2e origins) at the vault's address, as the vault Worker
 * does: real files only, under their own names (html_handling and not_found_handling "none"), never `_headers` or what
 * .assetsignore lists, each with the headers dist/vault/_headers gives its path. Each CSP also reports to the collector.
 */
export async function serveBuiltVault(context: BrowserContext): Promise<Served> {
  const served: Served = { reports: [], requests: [] };
  collectUnroutedReports(context, E2E_VAULT_ORIGIN, served);
  const hidden = new Set(['_headers', ...readFileSync(join(VAULT_DIST, '.assetsignore'), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)]);
  await context.route((u) => u.origin === E2E_VAULT_ORIGIN, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === REPORT_PATH) {
      await collectReport(route, served);
      return;
    }
    served.requests.push(pathname);
    const file = join(VAULT_DIST, decodeURIComponent(pathname));
    if (!file.startsWith(VAULT_DIST + sep) || !existsSync(file) || statSync(file).isDirectory() || hidden.has(basename(file))) {
      await route.fulfill({ status: 404, body: '' });
      return;
    }
    const headers = builtHeaders(pathname, VAULT_DIST);
    expect(headers['content-security-policy'], `the vault's CSP for ${pathname}`).toBeTruthy();
    headers['content-security-policy'] += `; report-uri ${REPORT_PATH}`;
    await route.fulfill({ status: 200, body: readFileSync(file), headers: { ...headers, 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' } });
  });
  return served;
}

/** Waits a moment for reports in flight, then asserts none arrived. */
export async function expectNoReports(page: Page, served: Served): Promise<void> {
  await page.waitForTimeout(750);
  expect(served.reports).toEqual([]);
}

/** Read the built parse Worker's weight without replacing its URL or message handler. */
export async function watchWorkerWeight(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __workerWeight: number | null };
    w.__workerWeight = null;
    window.Worker = new Proxy(window.Worker, {
      construct(Target, args: ConstructorParameters<typeof Worker>) {
        const worker = new Target(...args);
        if (/\/parse-worker[^/]*\.js$/.test(String(args[0]))) {
          worker.addEventListener('message', ({ data }) => {
            if (data.type === 'parsed' && data.ok) w.__workerWeight = data.weight as number;
          });
        }
        return worker;
      },
    });
  });
}

export type Seen = { enforced: string[]; reportOnly: string[]; console: string[] };

/**
 * Collects the page's CSP violations (by disposition), page errors and CSP console lines. Awaited (N7): the binding and
 * the listener are in place before the caller's next navigation, so an early violation is recorded, not lost.
 */
export async function watch(page: Page): Promise<Seen> {
  const seen: Seen = { enforced: [], reportOnly: [], console: [] };
  page.on('pageerror', (e) => seen.console.push(`page error: ${e.message}`));
  // Any CSP line in the console counts (review Minor 7: connect-src lines are no longer filtered out).
  page.on('console', (m) => { if (/Content Security Policy|Refused to|violates the following|Trusted Type/i.test(m.text())) seen.console.push(m.text()); });
  // A violation raised in a subframe (the Mermaid sandbox frames) is recorded with a `frame ` prefix, so a spec can tell
  // the frame's refusals from the app document's own.
  await page.exposeFunction('__csp', (disposition: string, text: string, inFrame: boolean) => {
    (disposition === 'enforce' ? seen.enforced : seen.reportOnly).push(inFrame ? `frame ${text}` : text);
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      (window as unknown as { __csp(d: string, t: string, f: boolean): void }).__csp(e.disposition, `${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`, window !== window.top);
    });
  });
  return seen;
}

export async function signIn(page: Page): Promise<void> {
  // R253: WebKit keeps the Secure sign-in cookies set over http://localhost but never sends them back, so the GitHub App
  // sign-in cannot finish in this harness. The hosted app is https; an https harness is on the final review's list.
  test.skip(page.context().browser()?.browserType().name() === 'webkit', 'WebKit sends no Secure cookies over http://localhost (Task 25 R253)');
  await page.context().route(/github(usercontent)?\.com/, (route) => route.abort());
  await page.goto('/');
  await page.getByRole('link', { name: 'Sign in with GitHub' }).click();
  await expect(page).toHaveURL(E2E_APP_ORIGIN + '/');
  // The redirect after sign-in is answered by the dev server, past the route above; reload so the built app (and its policy) is what runs.
  const res = await page.reload();
  const csp = res?.headers()['content-security-policy'] ?? '';
  expect(csp).toContain(`script-src ${E2E_APP_ORIGIN}/assets/`);
  expect(csp).toContain("style-src 'self'");
  expect(csp).toContain("default-src 'none'");
  await expect(page.locator('[data-role="who"]')).toContainText('Signed in as octo-e2e');
}

/**
 * Answers the gateway's getFileText with `text` (as GitHub's contents API would, base64), so a spec can open any document
 * through the real app. Every other operation still goes to the dev Worker and the mock GitHub.
 */
export async function serveFileText(context: BrowserContext, text: () => string): Promise<void> {
  await context.route(`${E2E_APP_ORIGIN}/api/gh/op`, async (route) => {
    let op: unknown;
    try { op = (JSON.parse(route.request().postData() ?? '{}') as { op?: unknown }).op; } catch { op = null; }
    if (op !== 'getFileText') { await route.fallback(); return; }
    const bytes = Buffer.from(text(), 'utf8');
    const body = { type: 'file', encoding: 'base64', size: bytes.length, sha: 'f'.repeat(40), content: bytes.toString('base64') };
    await route.fulfill({ status: 200, headers: { 'content-type': 'application/json', 'X-RMD-Raw': '1' }, body: JSON.stringify(body) });
  });
}
