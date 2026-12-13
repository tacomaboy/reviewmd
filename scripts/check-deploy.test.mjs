import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { checkDeploy, registrableDomain } from './check-deploy.mjs';
import { renderHeaders } from './write-headers.mjs';

const APP = 'https://app.example';
const VAULT = 'https://vault.app.example';

/** The headers each rule of a template sets, rendered for APP and VAULT (read here independently of check-deploy). */
function rendered(path) {
  const text = renderHeaders(readFileSync(new URL(path, import.meta.url), 'utf8'), { APP_ORIGIN: APP, VAULT_ORIGIN: VAULT });
  const rules = {};
  for (const block of text.split(/\r?\n\r?\n/)) {
    const [head, ...lines] = block.trim().split(/\r?\n/).map((line) => line.trim());
    if (!head) continue;
    rules[head] = Object.fromEntries(lines.filter((line) => !line.startsWith('!'))
      .map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]));
  }
  return rules;
}
const APP_RULES = rendered('../public/_headers.template');
const VAULT_RULES = rendered('../vault/public/_headers.template');
const APP_CSP = APP_RULES['/*']['Content-Security-Policy'];
const SANDBOX_CSP = APP_RULES['/sandbox/*']['Content-Security-Policy'];
const KEYS_CSP = VAULT_RULES['/keys.html']['Content-Security-Policy'];
const GATEWAY_CSP = VAULT_RULES['/*']['Content-Security-Policy'];

function goodRoutes() {
  const appHeaders = () => ({
    'Content-Security-Policy': APP_CSP,
    'Content-Security-Policy-Report-Only': APP_RULES['/*']['Content-Security-Policy-Report-Only'],
    'Reporting-Endpoints': APP_RULES['/*']['Reporting-Endpoints'],
    'Permissions-Policy': APP_RULES['/*']['Permissions-Policy'],
  });
  return {
    [`${APP}/#/x`]: { status: 200, headers: appHeaders() },
    [`${APP}/some/deep/path`]: { status: 200, headers: appHeaders() },
    [`${APP}/sandbox/mermaid`]: { status: 200, headers: { 'Content-Security-Policy': SANDBOX_CSP } },
    [`${VAULT}/`]: { status: 404, headers: {} },
    [`${VAULT}/index.html`]: { status: 404, headers: {} },
    [`${VAULT}/sandbox/mermaid`]: { status: 404, headers: {} },
    [`${VAULT}/sandbox/mermaid.html`]: { status: 404, headers: {} },
    [`${VAULT}/assets/x.js`]: { status: 404, headers: {} },
    [`${VAULT}/keys.html`]: { status: 200, headers: { 'Content-Security-Policy': KEYS_CSP } },
    [`${VAULT}/gateway.html`]: { status: 200, headers: { 'Content-Security-Policy': GATEWAY_CSP } },
  };
}

function makeFetch(routes) {
  return async (url, _options) => {
    const route = routes[url];
    if (route === 'throw') {
      throw new Error('network down');
    }
    if (!route) {
      throw new Error(`unmapped ${url}`);
    }
    return {
      status: route.status,
      headers: {
        get(name) {
          const key = Object.keys(route.headers).find(k => k.toLowerCase() === name.toLowerCase());
          return key ? route.headers[key] : null;
        }
      }
    };
  };
}

function run(routes) {
  return checkDeploy({ appOrigin: APP, vaultOrigin: VAULT, fetch: makeFetch(routes) });
}

/** Replaces one directive of a policy (or removes it, with `null`). */
function withDirective(policy, name, value) {
  const parts = policy.split(';').map((part) => part.trim());
  const at = parts.findIndex((part) => part.split(/\s+/)[0] === name);
  expect(at, `${name} is in the policy`).toBeGreaterThanOrEqual(0);
  if (value === null) parts.splice(at, 1);
  else parts[at] = `${name} ${value}`;
  return parts.join('; ');
}

describe('checkDeploy', () => {
  test('passes when every page has this version\'s headers and the vault serves only its two pages', async () => {
    expect(await run(goodRoutes())).toEqual([]);
  });

  test.each([
    '/',
    '/index.html',
    '/sandbox/mermaid',
    '/sandbox/mermaid.html',
    '/assets/x.js'
  ])('fails when vault path %s returns 200', async (path) => {
    const routes = goodRoutes();
    routes[`${VAULT}${path}`] = { status: 200, headers: {} };
    expect(await run(routes)).toEqual([`vault host served ${path} (expected 404)`]);
  });

  test('fails when keys.html is not 200', async () => {
    const routes = goodRoutes();
    routes[`${VAULT}/keys.html`].status = 503;
    expect(await run(routes)).toEqual(['vault /keys.html returned 503 (expected 200)']);
  });

  test.each(['/#/x', '/some/deep/path'])('fails when the deep link %s has no CSP', async (path) => {
    const routes = goodRoutes();
    delete routes[`${APP}${path}`].headers['Content-Security-Policy'];
    expect(await run(routes)).toEqual([`${APP}${path} has no Content-Security-Policy`]);
  });

  test.each(['/#/x', '/some/deep/path'])('requires all the app reporting headers at %s', async (path) => {
    const routes = goodRoutes();
    const address = `${APP}${path}`;
    const headers = routes[address].headers;
    delete headers['Reporting-Endpoints'];
    headers['Content-Security-Policy'] = headers['Content-Security-Policy'].replace('report-to csp', 'report-to other');
    headers['Content-Security-Policy-Report-Only'] = headers['Content-Security-Policy-Report-Only'].replace('; report-to csp', '');
    expect(await run(routes)).toEqual([
      `${address} Content-Security-Policy differs from this version's in report-to`,
      `${address} Content-Security-Policy-Report-Only differs from this version's in report-to`,
      `${address} has no Reporting-Endpoints entry for the app's CSP reports`,
    ]);
  });

  test('requires the reporting endpoint to point to the app origin', async () => {
    const routes = goodRoutes();
    routes[`${APP}/#/x`].headers['Reporting-Endpoints'] = `csp="${VAULT}/api/csp-report"`;
    expect(await run(routes)).toEqual([`${APP}/#/x has no Reporting-Endpoints entry for the app's CSP reports`]);
  });

  // F-55: directives are parsed and compared whole, never matched as substrings.
  test.each([
    ['a weaker script-src', 'script-src', `${APP}/assets/ 'unsafe-inline'`, 'script-src'],
    ['an extra connect-src', 'connect-src', "'self' https://api.github.com https://evil.example", 'connect-src'],
    ['frame-ancestors that only starts right', 'frame-ancestors', "'none' https://evil.example", 'frame-ancestors'],
    ['no object-src', 'object-src', null, 'object-src'],
  ])('fails when the app CSP has %s', async (_name, directive, value, named) => {
    const routes = goodRoutes();
    routes[`${APP}/#/x`].headers['Content-Security-Policy'] = withDirective(APP_CSP, directive, value);
    expect(await run(routes)).toEqual([`${APP}/#/x Content-Security-Policy differs from this version's in ${named}`]);
  });

  test('fails when the app CSP has a directive this version does not ship', async () => {
    const routes = goodRoutes();
    routes[`${APP}/#/x`].headers['Content-Security-Policy'] = `${APP_CSP}; worker-src blob:`;
    expect(await run(routes)).toEqual([`${APP}/#/x Content-Security-Policy differs from this version's in worker-src`]);
  });

  test('passes the same policy written in another order or spacing', async () => {
    const routes = goodRoutes();
    routes[`${APP}/#/x`].headers['Content-Security-Policy'] = APP_CSP.split(';')
      .map((d) => { const [name, ...values] = d.trim().split(/\s+/); return [name, ...values.reverse()].join('  '); })
      .reverse().join(' ;  ');
    expect(await run(routes)).toEqual([]);
  });

  // F-55: the app must frame exactly the vault it is deployed with.
  test.each([
    ['a mistyped vault address', `'self' https://vault.app.exmaple`],
    ['an extra origin', `'self' ${VAULT} https://evil.example`],
    ['no vault at all', "'self'"],
  ])('fails when the app CSP frame-src names %s', async (_name, value) => {
    const routes = goodRoutes();
    routes[`${APP}/some/deep/path`].headers['Content-Security-Policy'] = withDirective(APP_CSP, 'frame-src', value);
    expect(await run(routes)).toEqual([
      `${APP}/some/deep/path Content-Security-Policy frame-src does not name exactly the key vault ${VAULT} (was the app built with another vault address?)`,
    ]);
  });

  test('fails when the app\'s Permissions-Policy names another vault, or is missing', async () => {
    const routes = goodRoutes();
    routes[`${APP}/#/x`].headers['Permissions-Policy'] = APP_RULES['/*']['Permissions-Policy'].replace(VAULT, 'https://vault.other.example');
    delete routes[`${APP}/some/deep/path`].headers['Permissions-Policy'];
    const message = (path) => `${APP}${path} Permissions-Policy is not this version's (passkeys must be allowed only for the page itself and ${VAULT})`;
    expect(await run(routes)).toEqual([message('/#/x'), message('/some/deep/path')]);
  });

  test('fails when keys.html frame-ancestors has an extra origin', async () => {
    const routes = goodRoutes();
    routes[`${VAULT}/keys.html`].headers['Content-Security-Policy'] = withDirective(KEYS_CSP, 'frame-ancestors', `${APP} https://evil.example`);
    expect(await run(routes)).toEqual(["vault /keys.html frame-ancestors is not 'none'"]);
  });

  test('fails when keys.html has no frame-ancestors directive', async () => {
    const routes = goodRoutes();
    routes[`${VAULT}/keys.html`].headers['Content-Security-Policy'] = withDirective(KEYS_CSP, 'frame-ancestors', null);
    expect(await run(routes)).toEqual(["vault /keys.html frame-ancestors is not 'none'"]);
  });

  test('F-26: fails when keys.html may be framed by the app (it is a window of its own, never a frame)', async () => {
    const routes = goodRoutes();
    routes[`${VAULT}/keys.html`].headers['Content-Security-Policy'] = withDirective(KEYS_CSP, 'frame-ancestors', APP);
    expect(await run(routes)).toEqual(["vault /keys.html frame-ancestors is not 'none'"]);
  });

  test('fails when keys.html frame-ancestors is a different origin', async () => {
    const routes = goodRoutes();
    routes[`${VAULT}/keys.html`].headers['Content-Security-Policy'] = withDirective(KEYS_CSP, 'frame-ancestors', 'https://evil.example');
    expect(await run(routes)).toEqual(["vault /keys.html frame-ancestors is not 'none'"]);
  });

  // F-54: the vault's whole policy is compared, not only frame-ancestors.
  test.each([
    ['/keys.html', KEYS_CSP, 'script-src', "'self' 'unsafe-inline'"],
    ['/gateway.html', GATEWAY_CSP, 'script-src', "'self' 'unsafe-inline'"],
    ['/keys.html', KEYS_CSP, 'connect-src', 'https://api.github.com https://evil.example'],
    ['/gateway.html', GATEWAY_CSP, 'connect-src', 'https://api.github.com https://evil.example'],
    ['/gateway.html', GATEWAY_CSP, 'form-action', "'self'"],
  ])('fails when vault %s has a different %s', async (page, csp, directive, value) => {
    const routes = goodRoutes();
    routes[`${VAULT}${page}`].headers['Content-Security-Policy'] = withDirective(csp, directive, value);
    expect(await run(routes)).toEqual([`vault ${page} Content-Security-Policy differs from this version's in ${directive}`]);
  });

  test.each(['/keys.html', '/gateway.html'])('fails when vault %s has no CSP', async (page) => {
    const routes = goodRoutes();
    delete routes[`${VAULT}${page}`].headers['Content-Security-Policy'];
    expect(await run(routes)).toEqual([`vault ${page} has no Content-Security-Policy`]);
  });

  test.each([
    `${APP}/#/x`,
    `${APP}/some/deep/path`,
    `${APP}/sandbox/mermaid`,
    `${VAULT}/`,
    `${VAULT}/index.html`,
    `${VAULT}/sandbox/mermaid`,
    `${VAULT}/sandbox/mermaid.html`,
    `${VAULT}/assets/x.js`,
    `${VAULT}/keys.html`,
    `${VAULT}/gateway.html`
  ])('reports a fetch error for each request instead of throwing (%s)', async (url) => {
    const routes = goodRoutes();
    routes[url] = 'throw';
    expect(await run(routes)).toContain(`${url} could not be fetched`);
  });
});

describe('gateway.html (C1)', () => {
  const GW = `${VAULT}/gateway.html`;
  test('fails when gateway.html is not 200', async () => {
    const routes = goodRoutes();
    routes[GW].status = 404;
    expect(await run(routes)).toEqual(['vault /gateway.html returned 404 (expected 200)']);
  });
  test.each([
    [null],
    ['https://evil.example'],
    [`${APP} https://evil.example`],
    ["'none'"]
  ])('fails when gateway.html frame-ancestors is %s', async (value) => {
    const routes = goodRoutes();
    routes[GW].headers['Content-Security-Policy'] = withDirective(GATEWAY_CSP, 'frame-ancestors', value);
    expect(await run(routes)).toEqual(['vault /gateway.html frame-ancestors is not the app origin']);
  });
});

// F-55: the diagram sandbox is served under its own policy only; the app's two policies must be detached from it.
describe('the diagram sandbox page', () => {
  const SB = `${APP}/sandbox/mermaid`;
  test('fails when it is not served', async () => {
    const routes = goodRoutes();
    routes[SB].status = 404;
    expect(await run(routes)).toEqual([`${SB} returned 404 (expected 200)`]);
  });
  test('fails when the app\'s policy is attached as well', async () => {
    const routes = goodRoutes();
    routes[SB].headers['Content-Security-Policy'] = `${SANDBOX_CSP}, ${APP_CSP}`;
    expect(await run(routes)).toEqual([`${SB} has more than one Content-Security-Policy (the app's own policy must not apply to the diagram sandbox)`]);
  });
  test('fails when the app\'s report-only policy is attached', async () => {
    const routes = goodRoutes();
    routes[SB].headers['Content-Security-Policy-Report-Only'] = APP_RULES['/*']['Content-Security-Policy-Report-Only'];
    expect(await run(routes)).toEqual([`${SB} has a Content-Security-Policy-Report-Only (the app's own policy must not apply to the diagram sandbox)`]);
  });
  test('fails when it is served under the app\'s policy instead', async () => {
    const routes = goodRoutes();
    routes[SB].headers['Content-Security-Policy'] = APP_CSP;
    const failures = await run(routes);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(new RegExp(`^${SB} Content-Security-Policy differs from this version's in .*\\bsandbox\\b`));
  });
  test.each([
    ['sandbox', 'allow-scripts allow-same-origin'],
    ['connect-src', "'self'"],
    ['frame-ancestors', `${APP} https://evil.example`],
  ])('fails when its %s differs', async (directive, value) => {
    const routes = goodRoutes();
    routes[SB].headers['Content-Security-Policy'] = withDirective(SANDBOX_CSP, directive, value);
    expect(await run(routes)).toEqual([`${SB} Content-Security-Policy differs from this version's in ${directive}`]);
  });
  test('fails when it has no policy', async () => {
    const routes = goodRoutes();
    delete routes[SB].headers['Content-Security-Policy'];
    expect(await run(routes)).toEqual([`${SB} has no Content-Security-Policy`]);
  });
});

describe('same-site check (R54)', () => {
  const run = (appOrigin, vaultOrigin) =>
    checkDeploy({ appOrigin, vaultOrigin, fetch: async () => { throw new Error('offline'); } })
      .then((f) => f.filter((m) => m.includes('same site')));

  test('registrable domain: last two labels, workers.dev takes three', () => {
    expect(registrableDomain('app.example.com')).toBe('example.com');
    expect(registrableDomain('vault.app.example.com')).toBe('example.com');
    expect(registrableDomain('example.com')).toBe('example.com');
    expect(registrableDomain('localhost')).toBe('localhost');
    expect(registrableDomain('reviewmd.acct.workers.dev')).toBe('acct.workers.dev');
    expect(registrableDomain('reviewmd-vault.acct.workers.dev')).toBe('acct.workers.dev');
    expect(registrableDomain('acct.workers.dev')).toBe('acct.workers.dev');
  });

  // F-55: hosts under a suffix of more than one label (a shared platform, or a country's second level).
  test('registrable domain: shared platforms and country second levels take one label more', () => {
    expect(registrableDomain('app.example.co.uk')).toBe('example.co.uk');
    expect(registrableDomain('vault.app.example.com.au')).toBe('example.com.au');
    expect(registrableDomain('reviewmd.pages.dev')).toBe('reviewmd.pages.dev');
    expect(registrableDomain('preview.reviewmd.pages.dev')).toBe('reviewmd.pages.dev');
    expect(registrableDomain('someone.github.io')).toBe('someone.github.io');
    expect(registrableDomain('reviewmd.netlify.app')).toBe('reviewmd.netlify.app');
    expect(registrableDomain('Vault.Example.CO.UK.')).toBe('example.co.uk');
    // a plain two-letter country code with no common second level stays two labels
    expect(registrableDomain('app.example.de')).toBe('example.de');
  });

  test('same registrable domain passes, ports ignored', async () => {
    expect(await run('https://app.example.com', 'https://vault.example.com')).toEqual([]);
    expect(await run('http://localhost:5273', 'http://localhost:5274')).toEqual([]);
    expect(await run('https://a.acct.workers.dev', 'https://b.acct.workers.dev')).toEqual([]);
    expect(await run('https://app.example.co.uk', 'https://vault.example.co.uk')).toEqual([]);
  });

  test('different sites fail with a plain message', async () => {
    const [msg] = await run('https://app.example.com', 'https://vault.other.com');
    expect(msg).toContain('same site');
    expect(msg).not.toMatch(/PSL|registrable/i);
    expect(await run('https://a.acct1.workers.dev', 'https://b.acct2.workers.dev')).toHaveLength(1);
    expect(await run('https://reviewmd.workers.dev', 'https://vault.example.com')).toHaveLength(1);
  });

  test.each([
    ['https://app.example.co.uk', 'https://vault.other.co.uk'],
    ['https://reviewmd.pages.dev', 'https://reviewmd-vault.pages.dev'],
    ['https://someone.github.io', 'https://someone-else.github.io'],
    ['https://app.example.com.au', 'https://vault.other.com.au'],
  ])('F-55: %s and %s are different sites', async (app, vault) => {
    expect(await run(app, vault)).toHaveLength(1);
  });
});

describe('same-site check: schemes and IP addresses (M5)', () => {
  const run = (appOrigin, vaultOrigin) =>
    checkDeploy({ appOrigin, vaultOrigin, fetch: async () => { throw new Error('offline'); } })
      .then((f) => f.filter((m) => m.includes('same site')));

  test('different schemes are not the same site', async () => {
    expect(await run('http://app.example.com', 'https://vault.example.com')).toHaveLength(1);
  });
  test('IPv4 literals need the exact same host', async () => {
    expect(await run('http://10.0.0.1:5173', 'http://10.0.0.1:5174')).toEqual([]);
    expect(await run('http://10.0.0.1:5173', 'http://192.168.0.1:5174')).toHaveLength(1);
    expect(await run('http://10.0.1.1', 'http://10.0.2.1')).toHaveLength(1);
  });
  test('IPv6 literals need the exact same host', async () => {
    expect(await run('http://[::1]:5173', 'http://[::1]:5174')).toEqual([]);
    expect(await run('http://[2001:db8::1]', 'http://[2001:db8::2]')).toHaveLength(1);
  });
  test('localhost stays same-site across ports', async () => {
    expect(await run('http://localhost:5273', 'http://localhost:5274')).toEqual([]);
  });
});
