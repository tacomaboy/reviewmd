import { describe, expect, test } from 'vitest';
import worker from './index';
import { githubOriginsOk, handleConfig, type Env } from './config';

const limiter = { limit: async () => ({ success: true }) };

const baseEnv: Env = {
  GITHUB_APP_CLIENT_ID: 'id',
  GITHUB_APP_CLIENT_SECRET: 'secret',
  GITHUB_APP_SLUG: 'reviewmd-dev',
  SESSION_KEY: 'key',
  GITHUB_API_ORIGIN: 'https://api.github.com',
  GITHUB_WEB_ORIGIN: 'https://github.com',
  APP_ORIGIN: 'http://localhost:5173',
  VAULT_ORIGIN: 'http://localhost:5174',
  AUTH_LIMITER: limiter,
  PROXY_LIMITER: limiter,
  WRITE_LIMITER: limiter,
};

describe('config', () => {
  test('config reports githubApp false when any App secret is missing', async () => {
    const res = handleConfig({ ...baseEnv, GITHUB_APP_CLIENT_SECRET: undefined });
    expect(await res.json()).toEqual({
      githubApp: false,
      appSlug: null,
      vaultOrigin: 'http://localhost:5174',
    });
  });

  test('config reports githubApp true with slug when all secrets present', async () => {
    const res = handleConfig(baseEnv);
    expect(await res.json()).toEqual({
      githubApp: true,
      appSlug: 'reviewmd-dev',
      vaultOrigin: 'http://localhost:5174',
    });
  });
});

describe('GitHub origins (C1)', () => {
  const lo = { GITHUB_API_ORIGIN: 'http://localhost:5199', GITHUB_WEB_ORIGIN: 'http://localhost:5199' };
  test('https is fine', () => {
    expect(githubOriginsOk(baseEnv)).toBe(true);
    expect(githubOriginsOk({ ...baseEnv, APP_ORIGIN: 'https://x.workers.dev' })).toBe(true);
  });
  test('http loopback is fine only when APP_ORIGIN is loopback', () => {
    expect(githubOriginsOk({ ...baseEnv, ...lo })).toBe(true);
    expect(githubOriginsOk({ ...baseEnv, GITHUB_API_ORIGIN: 'http://127.0.0.1:1', GITHUB_WEB_ORIGIN: 'http://[::1]:2' })).toBe(true);
    expect(githubOriginsOk({ ...baseEnv, ...lo, APP_ORIGIN: 'https://x.workers.dev' })).toBe(false);
  });
  test('http to a non-loopback host is refused', () => {
    expect(githubOriginsOk({ ...baseEnv, GITHUB_API_ORIGIN: 'http://api.github.com' })).toBe(false);
    expect(githubOriginsOk({ ...baseEnv, GITHUB_WEB_ORIGIN: 'http://github.com' })).toBe(false);
    expect(githubOriginsOk({ ...baseEnv, GITHUB_API_ORIGIN: 'http://api.github.com', GITHUB_WEB_ORIGIN: 'http://github.com', APP_ORIGIN: 'http://localhost:5173' })).toBe(false);
  });
  test('an unparsable origin is refused', () => {
    expect(githubOriginsOk({ ...baseEnv, GITHUB_API_ORIGIN: 'not a url' })).toBe(false);
    expect(githubOriginsOk({ ...baseEnv, GITHUB_WEB_ORIGIN: '' })).toBe(false);
    expect(githubOriginsOk({ ...baseEnv, GITHUB_WEB_ORIGIN: 'ftp://github.com' })).toBe(false);
  });
  test('/api/config reports githubApp false when the origins are refused', async () => {
    const res = handleConfig({ ...baseEnv, GITHUB_API_ORIGIN: 'http://api.github.com' });
    expect(await res.json()).toEqual({ githubApp: false, appSlug: null, vaultOrigin: 'http://localhost:5174' });
  });
});

describe('routing', () => {
  const ctx = {} as ExecutionContext;

  test('unknown /api path returns 404 JSON with requestId', async () => {
    const res = await worker.fetch(new Request('http://localhost:5173/api/nope'), baseEnv, ctx);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { code: string; message: string; requestId: string };
    expect(body.code).toBe('not_found');
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('/api/config is served', async () => {
    const res = await worker.fetch(new Request('http://localhost:5173/api/config'), baseEnv, ctx);
    expect(res.status).toBe(200);
  });
});
