import { describe, expect, test } from 'vitest';
import { version } from '../package.json';
import { USER_AGENT } from './version';
import { GITHUB_TIMEOUT_MS, handleAuth, isSafeReturnTo, REDEEM_TIMEOUT_MS, type AuthDeps } from './auth';
import type { Env } from './config';
import { COOKIE_OAUTH, COOKIE_REFRESH, COOKIE_SESSION, type RefreshPayload, type SessionPayload } from './cookies';
import { loadKeyRing, seal, unseal } from './seal';
import { withApiHeaders } from './headers';

const APP = 'https://app.example';
const KEY = Buffer.alloc(32, 7).toString('base64url');
const NOW = 1_800_000_000_000;

type Call = { url: string; method: string; headers: Record<string, string>; body: string; signal: boolean };

function makeEnv(over: Partial<Env> = {}, limitOk = true): Env {
  return {
    GITHUB_APP_CLIENT_ID: 'Iv1.abc',
    GITHUB_APP_CLIENT_SECRET: 'shh-secret',
    GITHUB_APP_SLUG: 'reviewmd',
    SESSION_KEY: KEY,
    GITHUB_API_ORIGIN: 'https://api.gh.test',
    GITHUB_WEB_ORIGIN: 'https://gh.test',
    APP_ORIGIN: APP,
    VAULT_ORIGIN: 'https://vault.example',
    AUTH_LIMITER: { limit: async () => ({ success: limitOk }) },
    PROXY_LIMITER: { limit: async () => ({ success: true }) },
    WRITE_LIMITER: { limit: async () => ({ success: true }) },
    ...over,
  };
}

function stub(responses: Array<Response | (() => Response)>): { deps: AuthDeps; calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...responses];
  const deps: AuthDeps = {
    now: () => NOW,
    fetch: async (input, init) => {
      const req = new Request(input as string, init);
      calls.push({
        url: req.url,
        method: req.method,
        headers: Object.fromEntries(req.headers),
        body: await req.text(),
        signal: init?.signal instanceof AbortSignal,
      });
      const next = queue.shift();
      if (!next) throw new Error('unexpected fetch ' + req.url);
      return typeof next === 'function' ? next() : next;
    },
  };
  return { deps, calls };
}

/** A fetch that never answers until its signal aborts; the timeout is shortened so the test is quick. */
function hanging(): AuthDeps {
  return {
    now: () => NOW,
    timeoutMs: 20,
    redeemTimeoutMs: 20,
    fetch: (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (!sig) return; // no timeout signal: hangs, and the test times out
        sig.addEventListener('abort', () => reject(sig.reason));
      }),
  };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const tokenOk = (over: Record<string, unknown> = {}) =>
  json({
    access_token: 'ghu_new',
    expires_in: 28800,
    refresh_token: 'ghr_new',
    refresh_token_expires_in: 15811200,
    token_type: 'bearer',
    ...over,
  });

const guarded = (path: string, init: RequestInit & { cookie?: string } = {}) => {
  const { cookie, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set('Origin', APP);
  headers.set('X-ReviewMD', '1');
  headers.set('Sec-Fetch-Site', 'same-origin');
  if (rest.method && rest.method !== 'GET') headers.set('Content-Type', 'application/json');
  if (cookie) headers.set('Cookie', cookie);
  return new Request(APP + path, { ...rest, headers });
};

async function cookieHeader(env: Env, s?: Partial<SessionPayload> | null, r?: Partial<RefreshPayload> | null) {
  const ring = (await loadKeyRing(env))!;
  const parts: string[] = [];
  if (s !== null) {
    const p: SessionPayload = { at: 'ghu_old', exp: NOW + 1000, uid: 5, login: 'ada', sid: 'sid1', gen: 3, ...s };
    parts.push(`${COOKIE_SESSION}=${await seal(ring, 'session', COOKIE_SESSION, p)}`);
  }
  if (r !== null) {
    const p: RefreshPayload = {
      rt: 'ghr_old',
      rexp: NOW + 1e9,
      uid: 5,
      sid: 'sid1',
      gen: 3,
      cap: NOW + 1e9,
      ...r,
    };
    parts.push(`${COOKIE_REFRESH}=${await seal(ring, 'refresh', COOKIE_REFRESH, p)}`);
  }
  return parts.join('; ');
}

const setCookies = (res: Response) => res.headers.getSetCookie();
const findCookie = (res: Response, name: string) => setCookies(res).find((c) => c.startsWith(name + '='));
const cookieValue = (c: string) => c.split(';')[0]!.split('=').slice(1).join('=');

async function openCookie<T>(env: Env, res: Response, name: string, purpose: 'session' | 'refresh' | 'oauth') {
  const c = findCookie(res, name)!;
  return unseal<T>((await loadKeyRing(env))!, purpose, name, cookieValue(c));
}

async function startLogin(env: Env, returnTo?: string) {
  const { deps, calls } = stub([]);
  const q = returnTo === undefined ? '' : `?returnTo=${encodeURIComponent(returnTo)}`;
  const res = await handleAuth(
    new Request(`${APP}/api/auth/login${q}`, { headers: { 'CF-Connecting-IP': '1.2.3.4' } }),
    env,
    deps,
  );
  const loc = new URL(res.headers.get('location')!);
  const oauth = await openCookie<{ state: string; verifier: string; returnTo: string; exp: number }>(
    env,
    res,
    COOKIE_OAUTH,
    'oauth',
  );
  return { res, loc, oauth: oauth!, calls };
}

describe('isSafeReturnTo', () => {
  test('rejects //evil, /\\evil, https://evil, javascript:', () => {
    for (const bad of [
      '//evil',
      '/\\evil',
      'https://evil.example',
      'javascript:alert(1)',
      '/x',
      '',
      '/#/a//b',
      '/#/a\\b',
      '/\n',
      '#/x',
      '/#/é',
    ]) {
      expect(isSafeReturnTo(bad), bad).toBe(false);
    }
    expect(isSafeReturnTo('/')).toBe(true);
    expect(isSafeReturnTo('/#/o/r/pull/3')).toBe(true);
  });
});

describe('login', () => {
  test('sets __Host-rmd_oauth (Lax, 600) and redirects with state, S256 challenge, exact redirect_uri', async () => {
    const env = makeEnv();
    const { res, loc, oauth } = await startLogin(env, '/#/o/r/pull/3');
    expect(res.status).toBe(302);
    expect(loc.origin + loc.pathname).toBe('https://gh.test/login/oauth/authorize');
    expect(loc.searchParams.get('client_id')).toBe('Iv1.abc');
    expect(loc.searchParams.get('redirect_uri')).toBe(`${APP}/api/auth/callback`);
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256');
    expect(loc.searchParams.get('state')).toBe(oauth.state);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(oauth.verifier)));
    expect(loc.searchParams.get('code_challenge')).toBe(Buffer.from(digest).toString('base64url'));
    const c = findCookie(res, COOKIE_OAUTH)!;
    expect(c).toContain('Max-Age=600');
    expect(c).toContain('SameSite=Lax');
    expect(oauth.returnTo).toBe('/#/o/r/pull/3');
    expect(oauth.exp).toBe(NOW + 600_000);
  });

  test('state carries at least 128 bits of randomness', async () => {
    const { oauth } = await startLogin(makeEnv());
    expect(Buffer.from(oauth.state, 'base64url').length).toBeGreaterThanOrEqual(16);
    expect(Buffer.from(oauth.verifier, 'base64url').length).toBeGreaterThanOrEqual(32);
  });

  test('an unsafe returnTo falls back to /', async () => {
    const { oauth } = await startLogin(makeEnv(), '//evil.example');
    expect(oauth.returnTo).toBe('/');
  });
});

describe('rate limit and availability', () => {
  test('auth routes over AUTH_LIMITER (keyed by CF-Connecting-IP) return 429 without calling GitHub', async () => {
    const keys: string[] = [];
    const env = makeEnv({ AUTH_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: false }) } });
    const { deps, calls } = stub([]);
    const res = await handleAuth(
      new Request(`${APP}/api/auth/refresh`, { method: 'POST', headers: { 'CF-Connecting-IP': '9.9.9.9' } }),
      env,
      deps,
    );
    expect(res.status).toBe(429);
    expect((await res.json()) as { code: string }).toMatchObject({ code: 'rate_limited' });
    expect(keys).toEqual(['9.9.9.9']);
    expect(calls).toEqual([]);
  });

  test('the GET navigation routes over the limit redirect to /?signin=busy', async () => {
    const env = makeEnv({}, false);
    const { deps, calls } = stub([]);
    for (const p of ['/api/auth/login?returnTo=%2F', '/api/auth/callback?code=c&state=s']) {
      const res = await handleAuth(new Request(APP + p, { headers: { 'CF-Connecting-IP': '9.9.9.9' } }), env, deps);
      expect(res.status, p).toBe(303);
      expect(res.headers.get('location'), p).toBe(`${APP}/?signin=busy`);
      expect(withApiHeaders(res).headers.get('location'), p).toBe(`${APP}/?signin=busy`);
    }
    expect(calls).toEqual([]);
  });

  test('refused GitHub origins answer like the not-configured path and never fetch (C1)', async () => {
    const { deps, calls } = stub([]);
    const env = makeEnv({ GITHUB_API_ORIGIN: 'http://api.github.com', GITHUB_WEB_ORIGIN: 'http://github.com' });
    const nav = await handleAuth(guarded('/api/auth/login'), env, deps);
    expect(nav.status).toBe(303);
    expect(nav.headers.get('location')).toBe(`${APP}/?signin=unavailable`);
    const post = await handleAuth(guarded('/api/auth/refresh', { method: 'POST' }), env, deps);
    expect(post.status).toBe(503);
    expect((await post.json()) as { code: string }).toMatchObject({ code: 'app_unavailable' });
    const probe = await handleAuth(guarded('/api/session'), env, deps);
    expect(probe.status).toBe(401);
    expect(calls).toEqual([]);
  });

  test('without app secrets POST routes return 503 app_unavailable and GET navigations redirect to /?signin=unavailable', async () => {
    const { deps } = stub([]);
    for (const env of [
      makeEnv({ SESSION_KEY: undefined }),
      makeEnv({ GITHUB_APP_CLIENT_SECRET: undefined }),
      makeEnv({ GITHUB_APP_CLIENT_ID: undefined }),
    ]) {
      for (const [m, p] of [
        ['GET', '/api/auth/login'],
        ['GET', '/api/auth/callback'],
        ['POST', '/api/auth/refresh'],
        ['POST', '/api/auth/logout'],
        ['POST', '/api/auth/logout-everywhere'],
      ] as const) {
        const res = await handleAuth(guarded(p, { method: m }), env, deps);
        if (m === 'GET') {
          expect(res.status, p).toBe(303);
          expect(res.headers.get('location'), p).toBe(`${APP}/?signin=unavailable`);
        } else {
          expect(res.status, p).toBe(503);
          expect((await res.json()) as { code: string }).toMatchObject({ code: 'app_unavailable' });
        }
      }
    }
  });

  test('GET /api/session without app secrets is 401 signed_out', async () => {
    const res = await handleAuth(guarded('/api/session'), makeEnv({ SESSION_KEY: undefined }), stub([]).deps);
    expect(res.status).toBe(401);
    expect((await res.json()) as { code: string }).toMatchObject({ code: 'signed_out' });
  });
});

describe('callback', () => {
  const cb = (oauthCookie: string | null, qs: string) =>
    new Request(`${APP}/api/auth/callback?${qs}`, {
      headers: oauthCookie ? { Cookie: `${COOKIE_OAUTH}=${oauthCookie}` } : {},
    });
  const sealedOauth = async (env: Env, p: object) => seal((await loadKeyRing(env))!, 'oauth', COOKIE_OAUTH, p);

  const expectSignin = (res: Response, code: string) => {
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${APP}/?signin=${code}`);
    expect(findCookie(res, COOKIE_OAUTH)).toContain('Max-Age=0');
    expect(findCookie(res, COOKIE_SESSION)).toBeUndefined();
  };

  test('missing/mismatched/expired/malformed state or cookie redirects to /?signin=expired', async () => {
    const env = makeEnv();
    const sealed = await sealedOauth(env, { state: 'right', verifier: 'v', returnTo: '/', exp: NOW + 1000 });
    const { deps, calls } = stub([]);
    for (const req of [
      cb(sealed, 'code=c&state=wrong'),
      cb(sealed, 'code=c'),
      cb(null, 'code=c&state=right'),
      cb('garbage', 'code=c&state=right'),
    ]) {
      expectSignin(await handleAuth(req, env, deps), 'expired');
    }
    const expired = await sealedOauth(env, { state: 'right', verifier: 'v', returnTo: '/', exp: NOW - 1 });
    expectSignin(await handleAuth(cb(expired, 'code=c&state=right'), env, deps), 'expired');
    const malformed = await sealedOauth(env, { state: 'right', verifier: 1, returnTo: '/', exp: NOW + 1000 });
    expectSignin(await handleAuth(cb(malformed, 'code=c&state=right'), env, deps), 'expired');
    expect(calls).toEqual([]);
  });

  test('a GitHub error param (cancelled) redirects to /?signin=cancelled and reflects nothing', async () => {
    const env = makeEnv();
    const sealed = await sealedOauth(env, { state: 'right', verifier: 'v', returnTo: '/', exp: NOW + 1000 });
    const res = await handleAuth(
      cb(sealed, 'error=access_denied&error_description=%3Cb%3Ex%3C%2Fb%3E&state=right'),
      env,
      stub([]).deps,
    );
    expectSignin(res, 'cancelled');
    expect(res.headers.get('location')).not.toContain('access_denied');
  });

  test('token response lacking expires_in or refresh_token redirects to /?signin=unavailable', async () => {
    const env = makeEnv();
    for (const drop of ['expires_in', 'refresh_token', 'refresh_token_expires_in']) {
      const { oauth } = await startLogin(env);
      const sealed = await sealedOauth(env, oauth);
      const body: Record<string, unknown> = {
        access_token: 'ghu_new',
        expires_in: 1,
        refresh_token: 'r',
        refresh_token_expires_in: 2,
      };
      delete body[drop];
      const { deps, calls } = stub([json(body)]);
      const res = await handleAuth(cb(sealed, `code=c&state=${oauth.state}`), env, deps);
      expectSignin(res, 'unavailable');
      expect(calls).toHaveLength(1);
    }
  });

  test('the token request and /user call carry the shared User-Agent and a timeout signal', async () => {
    const env = makeEnv();
    const { oauth } = await startLogin(env);
    const sealed = await sealedOauth(env, oauth);
    const { deps, calls } = stub([tokenOk(), json({ id: 42, login: 'ada' })]);
    await handleAuth(cb(sealed, `code=c&state=${oauth.state}`), env, deps);
    expect(calls.map((c) => c.headers['user-agent'])).toEqual([USER_AGENT, USER_AGENT]);
    expect(calls.map((c) => c.signal)).toEqual([true, true]);
  });

  test('sets __Host-rmd_s and __Host-rmd_r with matching uid/sid and clears oauth cookie', async () => {
    const env = makeEnv();
    const { oauth } = await startLogin(env, '/#/o/r/pull/3');
    const sealed = await sealedOauth(env, oauth);
    const { deps, calls } = stub([tokenOk(), json({ id: 42, login: 'ada' })]);
    const res = await handleAuth(
      cb(sealed, `code=thecode&state=${oauth.state}&installation_id=77&setup_action=install`),
      env,
      deps,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/#/o/r/pull/3');
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe('https://gh.test/login/oauth/access_token');
    expect(calls[0]!.headers['accept']).toBe('application/json');
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toEqual({
      client_id: 'Iv1.abc',
      client_secret: 'shh-secret',
      code: 'thecode',
      code_verifier: oauth.verifier,
      redirect_uri: `${APP}/api/auth/callback`,
    });
    expect(calls[1]!.url).toBe('https://api.gh.test/user');
    expect(calls[1]!.headers['authorization']).toBe('Bearer ghu_new');
    const s = await openCookie<SessionPayload>(env, res, COOKIE_SESSION, 'session');
    const r = await openCookie<RefreshPayload>(env, res, COOKIE_REFRESH, 'refresh');
    expect(s).toMatchObject({ at: 'ghu_new', uid: 42, login: 'ada', gen: 1, exp: NOW + 28800_000 });
    expect(r).toMatchObject({
      rt: 'ghr_new',
      uid: 42,
      gen: 1,
      cap: NOW + 30 * 86_400_000,
      rexp: NOW + 15811200_000,
    });
    expect(r!.sid).toBe(s!.sid);
    expect(Buffer.from(s!.sid, 'base64url').length).toBe(16);
    expect(findCookie(res, COOKIE_SESSION)).toContain('SameSite=Strict');
    expect(findCookie(res, COOKIE_SESSION)).toContain('Max-Age=28800');
    expect(findCookie(res, COOKIE_OAUTH)).toContain('Max-Age=0');
  });

  test('ignores installation_id and setup_action query params', async () => {
    const env = makeEnv();
    const { oauth } = await startLogin(env);
    const sealed = await sealedOauth(env, oauth);
    const { deps, calls } = stub([tokenOk(), json({ id: 42, login: 'ada' })]);
    const res = await handleAuth(
      cb(sealed, `code=c&state=${oauth.state}&installation_id=1&setup_action=update`),
      env,
      deps,
    );
    expect(res.status).toBe(303);
    expect(calls[0]!.body).not.toContain('installation');
    expect(calls[0]!.body).not.toContain('setup_action');
  });

  test('a GitHub error, an upstream failure, or a failing /user redirects to /?signin=failed', async () => {
    const env = makeEnv();
    for (const responses of [
      [json({ error: 'bad_verification_code' })],
      [new Response('nope', { status: 503 })],
      [tokenOk(), new Response('nope', { status: 500 })],
    ]) {
      const { oauth } = await startLogin(env);
      const sealed = await sealedOauth(env, oauth);
      const res = await handleAuth(cb(sealed, `code=c&state=${oauth.state}`), env, stub(responses).deps);
      expectSignin(res, 'failed');
    }
  });

  test('a stalled GitHub call is aborted by the timeout and redirects to /?signin=failed', async () => {
    const env = makeEnv();
    const { oauth } = await startLogin(env);
    const sealed = await sealedOauth(env, oauth);
    const res = await handleAuth(cb(sealed, `code=c&state=${oauth.state}`), env, hanging());
    expectSignin(res, 'failed');
  });
});

describe('refresh', () => {
  test('rotates both cookies with gen + 1 and never extends the cap', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env, null, { cap: NOW + 5_000_000 });
    const { deps, calls } = stub([tokenOk(), json({ id: 5, login: 'ada' })]);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ exp: NOW + 28800_000, gen: 4, uid: 5 });
    const form = new URLSearchParams(calls[0]!.body);
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.get('refresh_token')).toBe('ghr_old');
    const s = await openCookie<SessionPayload>(env, res, COOKIE_SESSION, 'session');
    const r = await openCookie<RefreshPayload>(env, res, COOKIE_REFRESH, 'refresh');
    expect(s).toMatchObject({ at: 'ghu_new', uid: 5, login: 'ada', sid: 'sid1', gen: 4 });
    expect(r).toMatchObject({ rt: 'ghr_new', uid: 5, sid: 'sid1', gen: 4, cap: NOW + 5_000_000 });
  });

  test('keeps the login from a still-present access cookie without calling /user', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env);
    const { deps, calls } = stub([tokenOk()]);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  test('refuses when the two cookies belong to different sessions', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env, { sid: 'other' });
    const { deps, calls } = stub([]);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(401);
    expect(calls).toEqual([]);
  });

  test('reused refresh token returns 409 refresh_reused and clears cookies', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env, null);
    const { deps } = stub([json({ error: 'bad_refresh_token' })]);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(409);
    expect((await res.json()) as { code: string }).toMatchObject({ code: 'refresh_reused' });
    expect(findCookie(res, COOKIE_SESSION)).toContain('Max-Age=0');
    expect(findCookie(res, COOKIE_REFRESH)).toContain('Max-Age=0');
  });

  test('refresh past absolute cap returns 401 reauth without calling GitHub', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env, null, { cap: NOW - 1 });
    const { deps, calls } = stub([]);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(401);
    expect((await res.json()) as { code: string }).toMatchObject({ code: 'reauth' });
    expect(findCookie(res, COOKIE_REFRESH)).toContain('Max-Age=0');
    expect(calls).toEqual([]);
  });

  test('refresh past rexp returns 401 reauth; no cookie at all is 401 too', async () => {
    const env = makeEnv();
    const { deps } = stub([]);
    const past = await cookieHeader(env, null, { rexp: NOW });
    expect(
      (await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie: past }), env, deps)).status,
    ).toBe(401);
    expect((await handleAuth(guarded('/api/auth/refresh', { method: 'POST' }), env, deps)).status).toBe(401);
  });

  test('a GitHub outage keeps the cookies (502)', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env, null);
    const { deps } = stub([new Response('nope', { status: 503 })]);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(502);
    expect(setCookies(res)).toEqual([]);
  });
});

describe('refresh: uid check, placeholder, misconfigured, timeout', () => {
  test('a /user answer with a different uid is 401 reauth, cookies cleared, and the fresh token is revoked', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env, null);
    const { deps, calls } = stub([tokenOk(), json({ id: 99, login: 'mallory' }), new Response(null, { status: 204 })]);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(401);
    expect((await res.json()) as { code: string }).toMatchObject({ code: 'reauth' });
    expect(findCookie(res, COOKIE_SESSION)).toContain('Max-Age=0');
    expect(findCookie(res, COOKIE_REFRESH)).toContain('Max-Age=0');
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['POST', 'https://gh.test/login/oauth/access_token'],
      ['GET', 'https://api.gh.test/user'],
      ['DELETE', 'https://api.gh.test/applications/Iv1.abc/token'],
    ]);
    expect(JSON.parse(calls[2]!.body)).toEqual({ access_token: 'ghu_new' });
  });

  test('a failing /user still issues the session with the refresh cookie uid and login "unknown"', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env, null);
    const { deps } = stub([tokenOk(), new Response('x', { status: 500 })]);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(200);
    expect(await openCookie<SessionPayload>(env, res, COOKIE_SESSION, 'session')).toMatchObject({
      uid: 5,
      login: 'unknown',
    });
  });

  test('a misconfigured token response clears both session cookies', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env);
    const { deps } = stub([json({ access_token: 'ghu_new' })]);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(400);
    expect(findCookie(res, COOKIE_SESSION)).toContain('Max-Age=0');
    expect(findCookie(res, COOKIE_REFRESH)).toContain('Max-Age=0');
  });

  test('a stalled GitHub call is an upstream error and keeps the cookies', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, hanging());
    expect(res.status).toBe(502);
    expect(setCookies(res)).toEqual([]);
  });
});

describe('logout', () => {
  test('revokes the still-valid access token when redeeming the refresh token fails', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env);
    const { deps, calls } = stub([json({ error: 'bad_refresh_token' }), new Response(null, { status: 204 })]);
    const res = await handleAuth(guarded('/api/auth/logout', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(204);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']);
    expect(JSON.parse(calls[1]!.body)).toEqual({ access_token: 'ghu_old' });
  });

  test('stalled GitHub calls do not stop logout or logout-everywhere clearing the cookies', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env);
    for (const [p, status] of [['/api/auth/logout', 204], ['/api/auth/logout-everywhere', 200]] as const) {
      const res = await handleAuth(guarded(p, { method: 'POST', cookie }), env, hanging());
      expect(res.status, p).toBe(status);
      expect(findCookie(res, COOKIE_SESSION), p).toContain('Max-Age=0');
      expect(findCookie(res, COOKIE_REFRESH), p).toContain('Max-Age=0');
    }
  });


  test('redeems refresh token once, revokes the new access token, clears cookies', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env);
    const { deps, calls } = stub([tokenOk(), new Response(null, { status: 204 })]);
    const res = await handleAuth(guarded('/api/auth/logout', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(204);
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['POST', 'https://gh.test/login/oauth/access_token'],
      ['DELETE', 'https://api.gh.test/applications/Iv1.abc/token'],
    ]);
    expect(new URLSearchParams(calls[0]!.body).get('grant_type')).toBe('refresh_token');
    expect(calls[1]!.headers['authorization']).toBe('Basic ' + btoa('Iv1.abc:shh-secret'));
    expect(JSON.parse(calls[1]!.body)).toEqual({ access_token: 'ghu_new' });
    expect(findCookie(res, COOKIE_SESSION)).toContain('Max-Age=0');
    expect(findCookie(res, COOKIE_REFRESH)).toContain('Max-Age=0');
  });

  test('clears cookies and returns 204 even when GitHub fails', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env);
    const { deps } = stub([new Response('x', { status: 500 })]);
    const res = await handleAuth(guarded('/api/auth/logout', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(204);
    expect(findCookie(res, COOKIE_REFRESH)).toContain('Max-Age=0');
  });

  test('with no cookies it is a 204 and calls nothing', async () => {
    const { deps, calls } = stub([]);
    const res = await handleAuth(guarded('/api/auth/logout', { method: 'POST' }), makeEnv(), deps);
    expect(res.status).toBe(204);
    expect(calls).toEqual([]);
  });
});

describe('logout-everywhere', () => {
  test('calls DELETE /applications/{client_id}/grant with the current access token', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env);
    const { deps, calls } = stub([new Response(null, { status: 204 })]);
    const res = await handleAuth(guarded('/api/auth/logout-everywhere', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ revoked: true });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['DELETE', 'https://api.gh.test/applications/Iv1.abc/grant'],
    ]);
    expect(JSON.parse(calls[0]!.body)).toEqual({ access_token: 'ghu_old' });
    expect(findCookie(res, COOKIE_SESSION)).toContain('Max-Age=0');
  });
});

describe('session', () => {
  test('200 with login, uid, exp, gen; never the token', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env, {}, null);
    const res = await handleAuth(guarded('/api/session', { cookie }), env, stub([]).deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ login: 'ada', uid: 5, exp: NOW + 1000, gen: 3 });
  });

  test('401 signed_out without a cookie, with a tampered one, or with the wrong payload shape', async () => {
    const env = makeEnv();
    const ring = (await loadKeyRing(env))!;
    const bad = await seal(ring, 'session', COOKIE_SESSION, { at: '', exp: 1, uid: 1, login: 'a', sid: 's', gen: 1 });
    for (const cookie of [undefined, `${COOKIE_SESSION}=v1.x.y.z`, `${COOKIE_SESSION}=${bad}`]) {
      const res = await handleAuth(guarded('/api/session', cookie ? { cookie } : {}), env, stub([]).deps);
      expect(res.status).toBe(401);
      expect((await res.json()) as { code: string }).toMatchObject({ code: 'signed_out' });
    }
  });

  test('an access cookie past its exp is signed out', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env, { exp: NOW }, null);
    const res = await handleAuth(guarded('/api/session', { cookie }), env, stub([]).deps);
    expect(res.status).toBe(401);
  });
});

describe('request guard on auth routes', () => {
  test('session/refresh/logout require Origin === APP_ORIGIN and X-ReviewMD header → 403', async () => {
    const env = makeEnv();
    const { deps, calls } = stub([]);
    const routes: Array<[string, string]> = [
      ['GET', '/api/session'],
      ['POST', '/api/auth/refresh'],
      ['POST', '/api/auth/logout'],
      ['POST', '/api/auth/logout-everywhere'],
    ];
    for (const [method, path] of routes) {
      for (const strip of ['Origin', 'X-ReviewMD']) {
        const h = new Headers(guarded(path, { method }).headers);
        h.delete(strip);
        h.delete('Sec-Fetch-Site');
        const res = await handleAuth(new Request(APP + path, { method, headers: h }), env, deps);
        expect(res.status, `${method} ${path} without ${strip}`).toBe(403);
      }
      const wrong = new Headers(guarded(path, { method }).headers);
      wrong.set('Origin', 'https://evil.example');
      expect((await handleAuth(new Request(APP + path, { method, headers: wrong }), env, deps)).status).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  test('wrong method is 405', async () => {
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'GET' }), makeEnv(), stub([]).deps);
    expect(res.status).toBe(405);
  });

  test('responses through withApiHeaders carry the lockdown headers and keep Set-Cookie', async () => {
    const env = makeEnv();
    const { res } = await startLogin(env);
    const out = withApiHeaders(res);
    expect(out.headers.get('cache-control')).toBe('no-store');
    expect(out.headers.get('location')).toContain('/login/oauth/authorize');
    expect(out.headers.getSetCookie()).toHaveLength(1);
  });
});

describe('request ids and the User-Agent', () => {
  test('error bodies from guards and auth carry the id passed in', async () => {
    const env = makeEnv();
    const { deps } = stub([]);
    const bad = await handleAuth(new Request(APP + '/api/auth/refresh', { method: 'POST' }), env, deps, 'rid-1');
    expect(((await bad.json()) as { requestId: string }).requestId).toBe('rid-1');
    const nope = await handleAuth(guarded('/api/auth/refresh', { method: 'POST' }), env, deps, 'rid-2');
    expect(((await nope.json()) as { requestId: string }).requestId).toBe('rid-2');
    const unavailable = await handleAuth(
      guarded('/api/auth/logout', { method: 'POST' }),
      makeEnv({ SESSION_KEY: undefined }),
      deps,
      'rid-3',
    );
    expect(((await unavailable.json()) as { requestId: string }).requestId).toBe('rid-3');
  });

  test('USER_AGENT is Review-MD/<package.json version>', () => {
    expect(USER_AGENT).toBe(`Review-MD/${version}`);
  });

  test('logout calls carry the shared User-Agent', async () => {
    const env = makeEnv();
    const { deps, calls } = stub([tokenOk(), new Response(null, { status: 204 })]);
    await handleAuth(guarded('/api/auth/logout', { method: 'POST', cookie: await cookieHeader(env) }), env, deps);
    expect(calls.map((c) => c.headers['user-agent'])).toEqual([USER_AGENT, USER_AGENT]);
  });
});

describe('sign out everywhere reports whether the grant was removed (F-7)', () => {
  const everywhere = async (env: Env, cookie: string | undefined, deps: AuthDeps, headers: Record<string, string> = {}) =>
    handleAuth(guarded('/api/auth/logout-everywhere', { method: 'POST', headers, ...(cookie ? { cookie } : {}) }), env, deps);
  const cleared = (res: Response) => {
    expect(findCookie(res, COOKIE_SESSION)).toContain('Max-Age=0');
    expect(findCookie(res, COOKIE_REFRESH)).toContain('Max-Age=0');
  };
  const revoked = async (res: Response) => {
    expect(res.status).toBe(200);
    return ((await res.json()) as { revoked: unknown }).revoked;
  };

  test('GitHub answering 204 to the grant delete is revoked: true', async () => {
    const env = makeEnv();
    const { deps, calls } = stub([new Response(null, { status: 204 })]);
    const res = await everywhere(env, await cookieHeader(env), deps);
    expect(await revoked(res)).toBe(true);
    cleared(res);
    expect(calls.map((c) => [c.method, c.url])).toEqual([['DELETE', 'https://api.gh.test/applications/Iv1.abc/grant']]);
  });

  test('GitHub 5xx or 429 on every try is revoked: false, after also trying a token from the refresh cookie', async () => {
    for (const status of [500, 502, 429]) {
      const env = makeEnv();
      const { deps, calls } = stub([new Response('x', { status }), tokenOk(), new Response('x', { status })]);
      const res = await everywhere(env, await cookieHeader(env), deps);
      expect(await revoked(res), String(status)).toBe(false);
      cleared(res);
      expect(calls.map((c) => c.method)).toEqual(['DELETE', 'POST', 'DELETE']);
      expect(JSON.parse(calls[2]!.body)).toEqual({ access_token: 'ghu_new' });
    }
  });

  test('a GitHub that never answers (the timeout) is revoked: false, and the cookies are still cleared', async () => {
    const env = makeEnv();
    const res = await everywhere(env, await cookieHeader(env), hanging());
    expect(await revoked(res)).toBe(false);
    cleared(res);
  });

  test('no token to revoke with (no cookies, or an expired access cookie and a refresh GitHub refuses) is revoked: false', async () => {
    const env = makeEnv();
    const none = stub([]);
    const a = await everywhere(env, undefined, none.deps);
    expect(await revoked(a)).toBe(false);
    cleared(a);
    expect(none.calls).toEqual([]);
    const refused = stub([json({ error: 'bad_refresh_token' })]);
    const b = await everywhere(env, await cookieHeader(env, { exp: NOW - 1 }), refused.deps);
    expect(await revoked(b)).toBe(false);
    cleared(b);
    expect(refused.calls.map((c) => c.method)).toEqual(['POST']);
  });

  test('a 404 for the access token is not taken as "already gone": the refresh path is tried, and its 204 counts', async () => {
    const env = makeEnv();
    const { deps, calls } = stub([new Response(null, { status: 404 }), tokenOk(), new Response(null, { status: 204 })]);
    expect(await revoked(await everywhere(env, await cookieHeader(env), deps))).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['DELETE', 'POST', 'DELETE']);
  });

  test('a 404 for the access token and a spent refresh token (someone else refreshed it) is revoked: false', async () => {
    const env = makeEnv();
    const { deps } = stub([new Response(null, { status: 404 }), json({ error: 'bad_refresh_token' })]);
    expect(await revoked(await everywhere(env, await cookieHeader(env), deps))).toBe(false);
  });

  test('only a 204 counts: a 404 even for a token GitHub has just issued is revoked: false (the app asks the person to check)', async () => {
    const env = makeEnv();
    for (const status of [404, 422, 200]) {
      const { deps } = stub([new Response(null, { status }), tokenOk(), new Response(null, { status })]);
      expect(await revoked(await everywhere(env, await cookieHeader(env), deps)), String(status)).toBe(false);
    }
  });

  test('a tab still showing another account (X-RMD-Uid differs) revokes nothing, clears the cookies and says so (F-6)', async () => {
    const env = makeEnv();
    const { deps, calls } = stub([]);
    const res = await everywhere(env, await cookieHeader(env), deps, { 'X-RMD-Uid': '6' });
    expect(await revoked(res)).toBe(false);
    cleared(res);
    expect(calls).toEqual([]);
    const same = stub([new Response(null, { status: 204 })]);
    expect(await revoked(await everywhere(env, await cookieHeader(env), same.deps, { 'X-RMD-Uid': '5' }))).toBe(true);
  });

  test('the answer is plain JSON, never a GitHub detail', async () => {
    const env = makeEnv();
    const { deps } = stub([json({ message: 'secret upstream detail' }, 500), tokenOk(), json({ message: 'secret upstream detail' }, 500)]);
    const text = await (await everywhere(env, await cookieHeader(env), deps)).text();
    expect(JSON.parse(text)).toEqual({ revoked: false });
  });
});

describe('refresh is bound to the account the tab expects (F-6)', () => {
  test('X-RMD-Uid naming another account: 401 signed_out, no GitHub call, and the cookies are left alone', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env, null);
    const { deps, calls } = stub([]);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie, headers: { 'X-RMD-Uid': '6' } }), env, deps);
    expect(res.status).toBe(401);
    expect(Object.keys((await res.json()) as object).sort()).toEqual(['code', 'message', 'requestId']);
    expect(setCookies(res)).toEqual([]); // the other tab's sign-in is not touched
    expect(calls).toEqual([]);
  });

  test('a matching X-RMD-Uid, or none at all (page load), refreshes; the answer carries the uid', async () => {
    const env = makeEnv();
    for (const headers of [{ 'X-RMD-Uid': '5' }, {}] as Array<Record<string, string>>) {
      const { deps } = stub([tokenOk()]);
      const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie: await cookieHeader(env), headers }), env, deps);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ exp: NOW + 28800_000, gen: 4, uid: 5 });
    }
  });
});

describe('the token endpoint gets a longer timeout: a refresh token is single-use (F-33)', () => {
  test('a slow but successful refresh is kept, not cut off at the other calls\' timeout', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env);
    const deps: AuthDeps = {
      now: () => NOW,
      timeoutMs: 20,
      redeemTimeoutMs: 5000,
      fetch: (_input, init) => new Promise<Response>((resolve, reject) => {
        // GitHub takes longer than the short timeout to answer the token request.
        const t = setTimeout(() => resolve(tokenOk()), 120);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); reject(init.signal!.reason); });
      }),
    };
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(200);
    expect(await openCookie<RefreshPayload>(env, res, COOKIE_REFRESH, 'refresh')).toMatchObject({ rt: 'ghr_new' });
  });

  test('the default redeem timeout is several times the other calls\'', () => {
    expect(REDEEM_TIMEOUT_MS).toBeGreaterThanOrEqual(4 * GITHUB_TIMEOUT_MS);
  });
});

describe('the login survives a failed /user during refresh (F-34)', () => {
  test('sign-in stores the login in the refresh cookie too', async () => {
    const env = makeEnv();
    const { oauth } = await startLogin(env);
    const sealed = await seal((await loadKeyRing(env))!, 'oauth', COOKIE_OAUTH, oauth);
    const { deps } = stub([tokenOk(), json({ id: 42, login: 'ada' })]);
    const res = await handleAuth(new Request(`${APP}/api/auth/callback?code=c&state=${oauth.state}`, { headers: { Cookie: `${COOKIE_OAUTH}=${sealed}` } }), env, deps);
    expect(await openCookie<RefreshPayload>(env, res, COOKIE_REFRESH, 'refresh')).toMatchObject({ uid: 42, login: 'ada' });
  });

  test('with no access cookie and a failing /user, the refresh cookie\'s login is used, not "unknown"', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env, null, { login: 'ada' });
    const { deps } = stub([tokenOk(), new Response('x', { status: 500 })]);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(200);
    expect(await openCookie<SessionPayload>(env, res, COOKIE_SESSION, 'session')).toMatchObject({ uid: 5, login: 'ada' });
    expect(await openCookie<RefreshPayload>(env, res, COOKIE_REFRESH, 'refresh')).toMatchObject({ login: 'ada' });
  });

  test('a stored "unknown" is looked up again at the next refresh', async () => {
    const env = makeEnv();
    const cookie = await cookieHeader(env, { login: 'unknown' }, { login: 'unknown' });
    const { deps, calls } = stub([tokenOk(), json({ id: 5, login: 'ada' })]);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.url)).toContain('https://api.gh.test/user');
    expect(await openCookie<SessionPayload>(env, res, COOKIE_SESSION, 'session')).toMatchObject({ login: 'ada' });
  });

  test('a refresh cookie written before the login was stored in it still works', async () => {
    const env = makeEnv();
    const ring = (await loadKeyRing(env))!;
    const old = { rt: 'ghr_old', rexp: NOW + 1e9, uid: 5, sid: 'sid1', gen: 3, cap: NOW + 1e9 };
    const cookie = `${COOKIE_REFRESH}=${await seal(ring, 'refresh', COOKIE_REFRESH, old)}`;
    const { deps } = stub([tokenOk(), json({ id: 5, login: 'ada' })]);
    const res = await handleAuth(guarded('/api/auth/refresh', { method: 'POST', cookie }), env, deps);
    expect(res.status).toBe(200);
    expect(await openCookie<SessionPayload>(env, res, COOKIE_SESSION, 'session')).toMatchObject({ login: 'ada' });
  });
});
