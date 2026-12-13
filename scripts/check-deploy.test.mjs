import { describe, expect, test } from 'vitest';
import { checkDeploy, registrableDomain } from './check-deploy.mjs';

function goodRoutes() {
  const appHeaders = {
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; report-to csp",
    'Content-Security-Policy-Report-Only': "require-trusted-types-for 'script'; report-to csp",
    'Reporting-Endpoints': 'csp="https://app.example/api/csp-report"',
  };
  return {
    'https://app.example/#/x': {
      status: 200,
      headers: { ...appHeaders }
    },
    'https://app.example/some/deep/path': {
      status: 200,
      headers: { ...appHeaders }
    },
    'https://vault.app.example/': {
      status: 404,
      headers: {}
    },
    'https://vault.app.example/index.html': {
      status: 404,
      headers: {}
    },
    'https://vault.app.example/sandbox/mermaid': {
      status: 404,
      headers: {}
    },
    'https://vault.app.example/sandbox/mermaid.html': {
      status: 404,
      headers: {}
    },
    'https://vault.app.example/assets/x.js': {
      status: 404,
      headers: {}
    },
    'https://vault.app.example/keys.html': {
      status: 200,
      headers: { 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" }
    },
    'https://vault.app.example/gateway.html': {
      status: 200,
      headers: { 'Content-Security-Policy': "default-src 'none'; frame-ancestors https://app.example" }
    }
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
  return checkDeploy({
    appOrigin: 'https://app.example',
    vaultOrigin: 'https://vault.app.example',
    fetch: makeFetch(routes)
  });
}

describe('checkDeploy', () => {
  test('passes when CSP present on deep links and vault serves only vault files', async () => {
    expect(await run(goodRoutes())).toEqual([]);
  });

  test('fails when vault host serves index.html', async () => {
    const routes = goodRoutes();
    routes['https://vault.app.example/'] = { status: 200, headers: {} };
    expect(await run(routes)).toContain('vault host served / (expected 404)');
  });

  test('fails when deep link lacks CSP', async () => {
    const routes = goodRoutes();
    delete routes['https://app.example/some/deep/path'].headers['Content-Security-Policy'];
    expect(await run(routes)).toEqual([
      "https://app.example/some/deep/path has no Content-Security-Policy with frame-ancestors 'none'",
      'https://app.example/some/deep/path has no Content-Security-Policy with report-to csp',
    ]);
  });

  test.each([
    '/',
    '/index.html',
    '/sandbox/mermaid',
    '/sandbox/mermaid.html',
    '/assets/x.js'
  ])('fails when vault path %s returns 200', async (path) => {
    const routes = goodRoutes();
    routes[`https://vault.app.example${path}`] = { status: 200, headers: {} };
    expect(await run(routes)).toEqual([`vault host served ${path} (expected 404)`]);
  });

  test('fails when keys.html is not 200', async () => {
    const routes = goodRoutes();
    routes['https://vault.app.example/keys.html'].status = 503;
    expect(await run(routes)).toEqual(['vault /keys.html returned 503 (expected 200)']);
  });

  test('fails when the deep link /#/x lacks CSP', async () => {
    const routes = goodRoutes();
    delete routes['https://app.example/#/x'].headers['Content-Security-Policy'];
    expect(await run(routes)).toEqual([
      "https://app.example/#/x has no Content-Security-Policy with frame-ancestors 'none'",
      'https://app.example/#/x has no Content-Security-Policy with report-to csp',
    ]);
  });

  test.each(['/#/x', '/some/deep/path'])('requires all the app reporting headers at %s', async (path) => {
    const routes = goodRoutes();
    const address = `https://app.example${path}`;
    const headers = routes[address].headers;
    delete headers['Reporting-Endpoints'];
    headers['Content-Security-Policy'] = headers['Content-Security-Policy'].replace('report-to csp', 'report-to other');
    headers['Content-Security-Policy-Report-Only'] = headers['Content-Security-Policy-Report-Only'].replace('; report-to csp', '');
    expect(await run(routes)).toEqual([
      `${address} has no Reporting-Endpoints entry for the app's CSP reports`,
      `${address} has no Content-Security-Policy with report-to csp`,
      `${address} has no Content-Security-Policy-Report-Only with report-to csp`,
    ]);
  });

  test('requires the reporting endpoint to point to the app origin', async () => {
    const routes = goodRoutes();
    routes['https://app.example/#/x'].headers['Reporting-Endpoints'] = 'csp="https://vault.app.example/api/csp-report"';
    expect(await run(routes)).toEqual(["https://app.example/#/x has no Reporting-Endpoints entry for the app's CSP reports"]);
  });

  test('fails when keys.html frame-ancestors has an extra origin', async () => {
    const routes = goodRoutes();
    routes['https://vault.app.example/keys.html'].headers['Content-Security-Policy'] =
      "default-src 'none'; frame-ancestors https://app.example https://evil.example";
    expect(await run(routes)).toEqual(["vault /keys.html frame-ancestors is not 'none'"]);
  });

  test('fails when keys.html has no frame-ancestors directive', async () => {
    const routes = goodRoutes();
    routes['https://vault.app.example/keys.html'].headers['Content-Security-Policy'] =
      "default-src 'none'";
    expect(await run(routes)).toEqual(["vault /keys.html frame-ancestors is not 'none'"]);
  });

  test('F-26: fails when keys.html may be framed by the app (it is a window of its own, never a frame)', async () => {
    const routes = goodRoutes();
    routes['https://vault.app.example/keys.html'].headers['Content-Security-Policy'] =
      "default-src 'none'; frame-ancestors https://app.example";
    expect(await run(routes)).toEqual(["vault /keys.html frame-ancestors is not 'none'"]);
  });

  test('fails when keys.html frame-ancestors is a different origin', async () => {
    const routes = goodRoutes();
    routes['https://vault.app.example/keys.html'].headers['Content-Security-Policy'] =
      "default-src 'none'; frame-ancestors https://evil.example";
    expect(await run(routes)).toEqual(["vault /keys.html frame-ancestors is not 'none'"]);
  });

  test.each([
    'https://app.example/#/x',
    'https://app.example/some/deep/path',
    'https://vault.app.example/',
    'https://vault.app.example/index.html',
    'https://vault.app.example/sandbox/mermaid',
    'https://vault.app.example/sandbox/mermaid.html',
    'https://vault.app.example/assets/x.js',
    'https://vault.app.example/keys.html',
    'https://vault.app.example/gateway.html'
  ])('reports a fetch error for each request instead of throwing', async (url) => {
    const routes = goodRoutes();
    routes[url] = 'throw';
    expect(await run(routes)).toContain(`${url} could not be fetched`);
  });
});

describe('gateway.html (C1)', () => {
  const GW = 'https://vault.app.example/gateway.html';
  test('fails when gateway.html is not 200', async () => {
    const routes = goodRoutes();
    routes[GW].status = 404;
    expect(await run(routes)).toEqual(['vault /gateway.html returned 404 (expected 200)']);
  });
  test.each([
    ["default-src 'none'"],
    ["default-src 'none'; frame-ancestors https://evil.example"],
    ["default-src 'none'; frame-ancestors https://app.example https://evil.example"],
    ["default-src 'none'; frame-ancestors 'none'"]
  ])('fails when gateway.html CSP is %s', async (csp) => {
    const routes = goodRoutes();
    routes[GW].headers['Content-Security-Policy'] = csp;
    expect(await run(routes)).toEqual(['vault /gateway.html frame-ancestors is not the app origin']);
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

  test('same registrable domain passes, ports ignored', async () => {
    expect(await run('https://app.example.com', 'https://vault.example.com')).toEqual([]);
    expect(await run('http://localhost:5273', 'http://localhost:5274')).toEqual([]);
    expect(await run('https://a.acct.workers.dev', 'https://b.acct.workers.dev')).toEqual([]);
  });

  test('different sites fail with a plain message', async () => {
    const [msg] = await run('https://app.example.com', 'https://vault.other.com');
    expect(msg).toContain('same site');
    expect(msg).not.toMatch(/PSL|registrable/i);
    expect(await run('https://a.acct1.workers.dev', 'https://b.acct2.workers.dev')).toHaveLength(1);
    expect(await run('https://reviewmd.workers.dev', 'https://vault.example.com')).toHaveLength(1);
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
