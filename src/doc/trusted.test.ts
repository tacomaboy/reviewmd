import { afterEach, describe, expect, test, vi } from 'vitest';
import { isAllowedWorkerUrl, WORKER_POLICY, workerScriptUrl } from './trusted';

const ORIGIN = 'https://app.example';

// R91: the parse Worker's script address goes through its own Trusted Types policy, which hands out exactly one kind of file.
describe('isAllowedWorkerUrl', () => {
  test.each([
    '/assets/parse-worker-B1x_9-a.js',
    '/assets/parse-worker.js',
    `${ORIGIN}/assets/parse-worker-abc123.js`,
  ])('accepts %j', (url) => expect(isAllowedWorkerUrl(url, ORIGIN, false)).toBe(true));

  test.each([
    'https://evil.example/assets/parse-worker-abc.js',
    'http://app.example/assets/parse-worker-abc.js',
    `${ORIGIN}.evil.example/assets/parse-worker-abc.js`,
    '/assets/index-abc123.js',
    '/assets/DocumentView-abc.js',
    '/assets/parse-worker-x.js.map',
    '/assets/parse-worker-x.js?x',
    '/assets/parse-worker-x.js#x',
    '/assets/parse-worker-x.mjs',
    '/assets/parse-worker/../index-abc.js',
    '/assets/../assets/parse-worker-x.js',
    '/assets/sub/parse-worker-x.js',
    '//evil/assets/parse-worker.js',
    '//evil.example/assets/parse-worker-x.js',
    '/\\evil.example/assets/parse-worker-x.js',
    '/assets//parse-worker-x.js',
    '/assets/parse-worker-%2e%2e.js',
    'assets/parse-worker-x.js',
    'blob:https://app.example/1234',
    'data:text/javascript,postMessage(1)',
    'javascript:alert(1)',
    '/src/doc/parse-worker.ts',
    '/src/doc/parse-worker.ts?worker_file&type=module',
    ' /assets/parse-worker-x.js',
    '',
  ])('refuses %j in a production build', (url) => expect(isAllowedWorkerUrl(url, ORIGIN, false)).toBe(false));

  test('the dev server file is allowed only in a dev build, and only that file', () => {
    expect(isAllowedWorkerUrl('/src/doc/parse-worker.ts', ORIGIN, true)).toBe(true);
    expect(isAllowedWorkerUrl('/src/doc/parse-worker.ts?worker_file&type=module', ORIGIN, true)).toBe(true);
    expect(isAllowedWorkerUrl(`${ORIGIN}/src/doc/parse-worker.ts?worker_file&type=module`, ORIGIN, true)).toBe(true);
    for (const bad of ['/src/doc/parse-guard.ts', '/src/doc/parse-worker.ts?x', '/src/main.tsx', '/src/doc/parse-worker.ts#a', 'https://evil.example/src/doc/parse-worker.ts']) {
      expect(isAllowedWorkerUrl(bad, ORIGIN, true), bad).toBe(false);
    }
  });
});

describe('workerScriptUrl', () => {
  afterEach(() => vi.unstubAllGlobals());

  test(`creates the "${WORKER_POLICY}" policy (and no other), with createScriptURL only, which throws on anything refused`, async () => {
    expect(WORKER_POLICY).toBe('reviewmd-worker');
    const created: Array<{ name: string; rules: Record<string, unknown> }> = [];
    vi.stubGlobal('location', { origin: ORIGIN, href: `${ORIGIN}/#/` });
    vi.stubGlobal('trustedTypes', { createPolicy: (name: string, rules: Record<string, unknown>) => { created.push({ name, rules }); return rules; } });
    vi.resetModules();
    const fresh = await import('./trusted');
    expect(fresh.workerScriptUrl('/assets/parse-worker-abc.js')).toBe('/assets/parse-worker-abc.js');
    expect(() => fresh.workerScriptUrl('/assets/index-abc.js')).toThrow(TypeError);
    expect(() => fresh.workerScriptUrl('blob:https://app.example/1')).toThrow(TypeError);
    expect(created.map((c) => c.name)).toEqual(['reviewmd-worker']);
    expect(Object.keys(created[0]!.rules)).toEqual(['createScriptURL']);
  });

  test('without Trusted Types the same check still applies', () => {
    vi.stubGlobal('location', { origin: ORIGIN, href: `${ORIGIN}/` });
    vi.stubGlobal('trustedTypes', undefined);
    expect(workerScriptUrl('/assets/parse-worker-abc.js')).toBe('/assets/parse-worker-abc.js');
    expect(() => workerScriptUrl('data:text/javascript,1')).toThrow(TypeError);
  });

  test('in this (dev) test build the dev server file passes; in a production build it does not', () => {
    vi.stubGlobal('location', { origin: ORIGIN, href: `${ORIGIN}/` });
    vi.stubGlobal('trustedTypes', undefined);
    expect(import.meta.env.DEV).toBe(true);
    expect(workerScriptUrl('/src/doc/parse-worker.ts?worker_file&type=module')).toBe('/src/doc/parse-worker.ts?worker_file&type=module');
    vi.stubEnv('DEV', false);
    try {
      expect(() => workerScriptUrl('/src/doc/parse-worker.ts?worker_file&type=module')).toThrow(TypeError);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
