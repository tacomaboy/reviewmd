import { describe, expect, test } from 'vitest';
import { checkDeploy } from './check-deploy.mjs';

function makeFetch(routes) {
  return async (url, _options = {}) => {
    const route = routes[url];
    if (!route) {
      return {
        status: 404,
        headers: {
          get: () => null,
        },
      };
    }
    const headers = {
      get: (name) => {
        const key = Object.keys(route.headers).find(k => k.toLowerCase() === name.toLowerCase());
        return key ? route.headers[key] : null;
      },
    };
    return {
      status: route.status,
      headers,
      redirect: () => {
        throw new Error('Unexpected redirect');
      },
    };
  };
}

describe('checkDeploy', () => {
  test('passes when CSP present on deep links and vault serves only vault files', async () => {
    const fetch = makeFetch({
      'https://app.example/#/x': {
        status: 200,
        headers: { 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" },
      },
      'https://app.example/some/deep/path': {
        status: 200,
        headers: { 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" },
      },
      'https://vault.example/': { status: 404, headers: {} },
      'https://vault.example/index.html': { status: 404, headers: {} },
      'https://vault.example/sandbox/mermaid.html': { status: 404, headers: {} },
      'https://vault.example/assets/x.js': { status: 404, headers: {} },
      'https://vault.example/keys.html': {
        status: 200,
        headers: { 'content-security-policy': "default-src 'none'; frame-ancestors https://app.example" },
      },
    });

    const failures = await checkDeploy({
      appOrigin: 'https://app.example',
      vaultOrigin: 'https://vault.example',
      fetch,
    });

    expect(failures).toEqual([]);
  });

  test('fails when vault host serves index.html', async () => {
    const fetch = makeFetch({
      'https://app.example/#/x': {
        status: 200,
        headers: { 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" },
      },
      'https://app.example/some/deep/path': {
        status: 200,
        headers: { 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" },
      },
      'https://vault.example/': { status: 200, headers: {} },
      'https://vault.example/index.html': { status: 404, headers: {} },
      'https://vault.example/sandbox/mermaid.html': { status: 404, headers: {} },
      'https://vault.example/assets/x.js': { status: 404, headers: {} },
      'https://vault.example/keys.html': {
        status: 200,
        headers: { 'content-security-policy': "default-src 'none'; frame-ancestors https://app.example" },
      },
    });

    const failures = await checkDeploy({
      appOrigin: 'https://app.example',
      vaultOrigin: 'https://vault.example',
      fetch,
    });

    expect(failures).toContain('vault host served / (expected 404)');
  });

  test('fails when deep link lacks CSP', async () => {
    const fetch = makeFetch({
      'https://app.example/#/x': {
        status: 200,
        headers: { 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" },
      },
      'https://app.example/some/deep/path': {
        status: 200,
        headers: {},
      },
      'https://vault.example/': { status: 404, headers: {} },
      'https://vault.example/index.html': { status: 404, headers: {} },
      'https://vault.example/sandbox/mermaid.html': { status: 404, headers: {} },
      'https://vault.example/assets/x.js': { status: 404, headers: {} },
      'https://vault.example/keys.html': {
        status: 200,
        headers: { 'content-security-policy': "default-src 'none'; frame-ancestors https://app.example" },
      },
    });

    const failures = await checkDeploy({
      appOrigin: 'https://app.example',
      vaultOrigin: 'https://vault.example',
      fetch,
    });

    expect(failures.some(f => f.includes('/some/deep/path'))).toBe(true);
  });

  test('fails when keys.html frame-ancestors is not the app origin', async () => {
    const fetch = makeFetch({
      'https://app.example/#/x': {
        status: 200,
        headers: { 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" },
      },
      'https://app.example/some/deep/path': {
        status: 200,
        headers: { 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" },
      },
      'https://vault.example/': { status: 404, headers: {} },
      'https://vault.example/index.html': { status: 404, headers: {} },
      'https://vault.example/sandbox/mermaid.html': { status: 404, headers: {} },
      'https://vault.example/assets/x.js': { status: 404, headers: {} },
      'https://vault.example/keys.html': {
        status: 200,
        headers: { 'content-security-policy': "default-src 'none'; frame-ancestors https://evil.example" },
      },
    });

    const failures = await checkDeploy({
      appOrigin: 'https://app.example',
      vaultOrigin: 'https://vault.example',
      fetch,
    });

    expect(failures.length).toBeGreaterThan(0);
    expect(failures.some(f => f.includes('keys.html'))).toBe(true);
  });
});
