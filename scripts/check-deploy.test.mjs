import { describe, expect, test } from 'vitest';
import { checkDeploy } from './check-deploy.mjs';

function goodRoutes() {
  return {
    'https://app.example/#/x': {
      status: 200,
      headers: { 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" }
    },
    'https://app.example/some/deep/path': {
      status: 200,
      headers: { 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" }
    },
    'https://vault.example/': {
      status: 404,
      headers: {}
    },
    'https://vault.example/index.html': {
      status: 404,
      headers: {}
    },
    'https://vault.example/sandbox/mermaid.html': {
      status: 404,
      headers: {}
    },
    'https://vault.example/assets/x.js': {
      status: 404,
      headers: {}
    },
    'https://vault.example/keys.html': {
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
    vaultOrigin: 'https://vault.example',
    fetch: makeFetch(routes)
  });
}

describe('checkDeploy', () => {
  test('passes when CSP present on deep links and vault serves only vault files', async () => {
    expect(await run(goodRoutes())).toEqual([]);
  });

  test('fails when vault host serves index.html', async () => {
    const routes = goodRoutes();
    routes['https://vault.example/'] = { status: 200, headers: {} };
    expect(await run(routes)).toContain('vault host served / (expected 404)');
  });

  test('fails when deep link lacks CSP', async () => {
    const routes = goodRoutes();
    delete routes['https://app.example/some/deep/path'].headers['Content-Security-Policy'];
    expect(await run(routes)).toEqual([
      "https://app.example/some/deep/path has no Content-Security-Policy with frame-ancestors 'none'"
    ]);
  });

  test.each([
    '/',
    '/index.html',
    '/sandbox/mermaid.html',
    '/assets/x.js'
  ])('fails when vault path %s returns 200', async (path) => {
    const routes = goodRoutes();
    routes[`https://vault.example${path}`] = { status: 200, headers: {} };
    expect(await run(routes)).toEqual([`vault host served ${path} (expected 404)`]);
  });

  test('fails when keys.html is not 200', async () => {
    const routes = goodRoutes();
    routes['https://vault.example/keys.html'].status = 503;
    expect(await run(routes)).toEqual(['vault /keys.html returned 503 (expected 200)']);
  });

  test('fails when the deep link /#/x lacks CSP', async () => {
    const routes = goodRoutes();
    delete routes['https://app.example/#/x'].headers['Content-Security-Policy'];
    expect(await run(routes)).toEqual([
      "https://app.example/#/x has no Content-Security-Policy with frame-ancestors 'none'"
    ]);
  });

  test('fails when keys.html frame-ancestors has an extra origin', async () => {
    const routes = goodRoutes();
    routes['https://vault.example/keys.html'].headers['Content-Security-Policy'] =
      "default-src 'none'; frame-ancestors https://app.example https://evil.example";
    expect(await run(routes)).toEqual(['vault /keys.html frame-ancestors is not the app origin']);
  });

  test('fails when keys.html has no frame-ancestors directive', async () => {
    const routes = goodRoutes();
    routes['https://vault.example/keys.html'].headers['Content-Security-Policy'] =
      "default-src 'none'";
    expect(await run(routes)).toEqual(['vault /keys.html frame-ancestors is not the app origin']);
  });

  test('fails when keys.html frame-ancestors is a different origin', async () => {
    const routes = goodRoutes();
    routes['https://vault.example/keys.html'].headers['Content-Security-Policy'] =
      "default-src 'none'; frame-ancestors https://evil.example";
    expect(await run(routes)).toEqual(['vault /keys.html frame-ancestors is not the app origin']);
  });

  test.each([
    'https://app.example/#/x',
    'https://app.example/some/deep/path',
    'https://vault.example/',
    'https://vault.example/index.html',
    'https://vault.example/sandbox/mermaid.html',
    'https://vault.example/assets/x.js',
    'https://vault.example/keys.html'
  ])('reports a fetch error for each request instead of throwing', async (url) => {
    const routes = goodRoutes();
    routes[url] = 'throw';
    expect(await run(routes)).toContain(`${url} could not be fetched`);
  });
});
