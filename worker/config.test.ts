import { describe, expect, test } from 'vitest';
import worker from './index';
import { githubOriginsOk, handleConfig, type Env } from './config';

const limiter = { limit: async () => ({ success: true }) };
const KEY = Buffer.alloc(32, 7).toString('base64url');

const baseEnv: Env = {
  GITHUB_APP_CLIENT_ID: 'id',
  GITHUB_APP_CLIENT_SECRET: 'secret',
  GITHUB_APP_SLUG: 'reviewmd-dev',
  SESSION_KEY: KEY,
  GITHUB_API_ORIGIN: 'https://api.github.com',
  GITHUB_WEB_ORIGIN: 'https://github.com',
  APP_ORIGIN: 'http://localhost:5173',
  VAULT_ORIGIN: 'http://localhost:5174',
  AUTH_LIMITER: limiter,
  PROXY_LIMITER: limiter,
  WRITE_LIMITER: limiter,
};

const OFF = { githubApp: false, appSlug: null, vaultOrigin: 'http://localhost:5174' };

describe('config', () => {
  test('config reports githubApp false when any App secret is missing', async () => {
    const res = await handleConfig({ ...baseEnv, GITHUB_APP_CLIENT_SECRET: undefined });
    expect(await res.json()).toEqual(OFF);
  });

  test('config reports githubApp true with slug when all secrets present', async () => {
    const res = await handleConfig(baseEnv);
    expect(await res.json()).toEqual({
      githubApp: true,
      appSlug: 'reviewmd-dev',
      vaultOrigin: 'http://localhost:5174',
    });
  });

  test('a SESSION_KEY the Worker cannot use hides the button, as sign-in would only fail (F-31)', async () => {
    for (const SESSION_KEY of [
      'key',
      Buffer.alloc(32, 7).toString('base64'), // padded standard base64, as `openssl rand -base64 32` prints it
      Buffer.alloc(16, 7).toString('base64url'),
    ]) {
      expect(await (await handleConfig({ ...baseEnv, SESSION_KEY })).json(), SESSION_KEY).toEqual(OFF);
    }
  });

  test('a SESSION_KEY_PREVIOUS that is set but unusable is a configuration error, not silently ignored (F-31)', async () => {
    const res = await handleConfig({ ...baseEnv, SESSION_KEY_PREVIOUS: Buffer.alloc(32, 8).toString('base64') });
    expect(await res.json()).toEqual(OFF);
    const good = await handleConfig({ ...baseEnv, SESSION_KEY_PREVIOUS: Buffer.alloc(32, 8).toString('base64url') });
    expect(await good.json()).toMatchObject({ githubApp: true });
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
    const res = await handleConfig({ ...baseEnv, GITHUB_API_ORIGIN: 'http://api.github.com' });
    expect(await res.json()).toEqual(OFF);
  });
});

describe('routing', () => {
  const ctx = {} as ExecutionContext;
  /** What the app's own fetch sends: a same-origin GET carries no Origin, but does carry Sec-Fetch-Site (session.ts readConfig). */
  const appGet = (headers: Record<string, string> = {}, method = 'GET') =>
    new Request('http://localhost:5173/api/config', { method, headers: { 'X-ReviewMD': '1', 'Sec-Fetch-Site': 'same-origin', ...headers } });

  test('unknown /api path returns 404 JSON with requestId', async () => {
    const res = await worker.fetch(new Request('http://localhost:5173/api/nope'), baseEnv, ctx);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { code: string; message: string; requestId: string };
    expect(body.code).toBe('not_found');
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('/api/config is served to the app, with the lockdown headers', async () => {
    for (const req of [appGet(), appGet({ Origin: 'http://localhost:5173' })]) {
      const res = await worker.fetch(req, baseEnv, ctx);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ githubApp: true });
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  test('/api/config goes through the same request checks as every other /api route, so csp-report stays the one exception (F-30)', async () => {
    const refused: Array<[string, Request, number]> = [
      ['no headers at all', new Request('http://localhost:5173/api/config'), 403],
      ['no X-ReviewMD', appGet({ 'X-ReviewMD': '' }), 403],
      ['another site', appGet({ Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }), 403],
      ['a cross-site fetch without Origin', appGet({ 'Sec-Fetch-Site': 'cross-site' }), 403],
      ['POST', appGet({ Origin: 'http://localhost:5173', 'Content-Type': 'application/json' }, 'POST'), 405],
    ];
    for (const [name, req, status] of refused) {
      const res = await worker.fetch(req, baseEnv, ctx);
      expect(res.status, name).toBe(status);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort(), name).toEqual(['code', 'message', 'requestId']);
      expect(JSON.stringify(body), name).not.toContain('reviewmd-dev');
    }
  });
});
