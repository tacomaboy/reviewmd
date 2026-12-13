import { githubOriginsOk, type Env } from './config';
import {
  COOKIE_OAUTH,
  COOKIE_REFRESH,
  COOKIE_SESSION,
  readCookies,
  serializeCookie,
  type RefreshPayload,
  type SessionPayload,
} from './cookies';
import { checkApiRequest } from './guards';
import { apiError } from './headers';
import { parseOauthPayload, parseRefreshPayload, parseSessionPayload } from './payloads';
import { loadKeyRing, seal, unseal, type KeyRing, type Purpose } from './seal';
import { USER_AGENT } from './version';

export interface AuthDeps {
  fetch: typeof fetch;
  now: () => number;
  /** Per-call limit for outbound GitHub requests other than the token endpoint; tests shorten it. */
  timeoutMs?: number;
  /** Limit for the token endpoint (redeem); tests shorten it. */
  redeemTimeoutMs?: number;
}
const defaultDeps: AuthDeps = { fetch: (...a) => fetch(...a), now: () => Date.now() };

const SESSION_MAX_AGE = 28800;
const OAUTH_MAX_AGE = 600;
const REFRESH_CAP_MS = 30 * 86_400_000;
export const GITHUB_TIMEOUT_MS = 5000;
/**
 * The token endpoint gets much longer (F-33). A refresh token works once: if GitHub rotates it but answers after we gave
 * up, the cookie keeps the spent token and the next refresh looks like a takeover. Waiting is cheaper than that.
 */
export const REDEEM_TIMEOUT_MS = 25_000;
const API_VERSION = '2026-03-10';
/** Shown when GitHub would not say who signed in; looked up again at the next refresh (F-34). */
const UNKNOWN_LOGIN = 'unknown';

/** Every outbound GitHub call carries this signal, so a stalled GitHub never hangs a request. */
const timeout = (deps: AuthDeps) => AbortSignal.timeout(deps.timeoutMs ?? GITHUB_TIMEOUT_MS);

/**
 * X-RMD-Uid: the GitHub user id the calling tab was loaded for (F-6). A tab still showing one account must never act on,
 * renew or revoke another account's sign-in that a different tab put in the shared cookies. Absent means the tab does
 * not know yet (a page load), which only a refresh and sign-out allow; the proxy requires it.
 */
export const uidMatches = (req: Request, uid: number): boolean => {
  const said = req.headers.get('x-rmd-uid');
  return said === null || said === String(uid);
};

const enc = new TextEncoder();
const b64u = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const randomB64u = (n: number) => b64u(crypto.getRandomValues(new Uint8Array(n)));

/** Only `/` or `/#/...` on this site: printable ASCII only, no `//`, no backslashes. */
export function isSafeReturnTo(s: string): boolean {
  if (s !== '/' && !s.startsWith('/#/')) return false;
  if (s.includes('//') || s.includes('\\')) return false;
  return /^[\x21-\x7e]+$/.test(s);
}

function constantTimeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

type Creds = { id: string; secret: string; ring: KeyRing };

function clearCookies(res: Response, which: Array<'s' | 'r' | 'oauth'>): Response {
  for (const w of which) {
    const [name, sameSite] =
      w === 's' ? [COOKIE_SESSION, 'Strict'] : w === 'r' ? [COOKIE_REFRESH, 'Strict'] : [COOKIE_OAUTH, 'Lax'];
    res.headers.append('Set-Cookie', serializeCookie(name!, '', { maxAge: 0, sameSite: sameSite as 'Strict' | 'Lax' }));
  }
  return res;
}
/** Navigation failures go back to the app with a fixed code; nothing from the request is ever put in the URL. */
type SigninCode = 'cancelled' | 'expired' | 'failed' | 'unavailable' | 'busy';
const signinRedirect = (env: Env, code: SigninCode) =>
  new Response(null, { status: 303, headers: { Location: `${env.APP_ORIGIN}/?signin=${code}` } });
type ErrFn = (status: number, code: string, message: string) => Response;
const withClearedSession = (res: Response) => clearCookies(res, ['s', 'r']);

async function openCookie<T>(
  ring: KeyRing,
  req: Request,
  purpose: Purpose,
  name: string,
  parse: (v: unknown) => T | null,
): Promise<T | null> {
  const cookies = readCookies(req);
  if (cookies === 'duplicate') return null;
  const raw = cookies.get(name);
  if (!raw) return null;
  return parse(await unseal<unknown>(ring, purpose, name, raw));
}

type TokenSet = { accessToken: string; expiresIn: number; refreshToken: string; refreshExpiresIn: number };
type Redeem =
  | { ok: true; t: TokenSet }
  | { ok: false; kind: 'github_error'; error: string }
  | { ok: false; kind: 'misconfigured' | 'upstream' };

const isPosNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** Posts to GitHub's token endpoint. Checks both the HTTP status and the `error` field. */
async function redeem(env: Env, deps: AuthDeps, c: Creds, params: Record<string, string>): Promise<Redeem> {
  let res: Response;
  try {
    res = await deps.fetch(`${env.GITHUB_WEB_ORIGIN}/login/oauth/access_token`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': USER_AGENT,
      },
      body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, ...params }),
      redirect: 'manual',
      signal: AbortSignal.timeout(deps.redeemTimeoutMs ?? REDEEM_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, kind: 'upstream' };
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* fall through */
  }
  const o = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null;
  if (o && typeof o['error'] === 'string') return { ok: false, kind: 'github_error', error: o['error'] };
  if (!res.ok || !o) return { ok: false, kind: 'upstream' };
  const { access_token, expires_in, refresh_token, refresh_token_expires_in } = o;
  if (
    typeof access_token !== 'string' ||
    !access_token ||
    typeof refresh_token !== 'string' ||
    !refresh_token ||
    !isPosNum(expires_in) ||
    !isPosNum(refresh_token_expires_in)
  ) {
    return { ok: false, kind: 'misconfigured' };
  }
  return {
    ok: true,
    t: { accessToken: access_token, expiresIn: expires_in, refreshToken: refresh_token, refreshExpiresIn: refresh_token_expires_in },
  };
}

async function fetchUser(env: Env, deps: AuthDeps, token: string): Promise<{ uid: number; login: string } | null> {
  try {
    const res = await deps.fetch(`${env.GITHUB_API_ORIGIN}/user`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': API_VERSION,
        'User-Agent': USER_AGENT,
      },
      redirect: 'manual',
      signal: timeout(deps),
    });
    if (!res.ok) return null;
    const u = (await res.json()) as { id?: unknown; login?: unknown };
    if (typeof u.id !== 'number' || typeof u.login !== 'string' || !u.login) return null;
    return { uid: u.id, login: u.login };
  } catch {
    return null;
  }
}

/** A revocation call: GitHub's status (204 means done), or null when GitHub could not be reached in time. */
async function appDelete(env: Env, deps: AuthDeps, c: Creds, what: 'token' | 'grant', accessToken: string): Promise<number | null> {
  try {
    const res = await deps.fetch(`${env.GITHUB_API_ORIGIN}/applications/${encodeURIComponent(c.id)}/${what}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Basic ${btoa(`${c.id}:${c.secret}`)}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': API_VERSION,
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({ access_token: accessToken }),
      redirect: 'manual',
      signal: timeout(deps),
    });
    return res.status;
  } catch {
    return null;
  }
}

async function issueSession(
  ring: KeyRing,
  res: Response,
  now: number,
  t: TokenSet,
  who: { uid: number; login: string; sid: string; gen: number; cap: number },
): Promise<{ exp: number }> {
  const exp = now + t.expiresIn * 1000;
  const rexp = now + t.refreshExpiresIn * 1000;
  const s: SessionPayload = { at: t.accessToken, exp, uid: who.uid, login: who.login, sid: who.sid, gen: who.gen };
  // The login rides in the refresh cookie too, so a failed GitHub lookup at refresh time can fall back on it (F-34).
  const r: RefreshPayload = { rt: t.refreshToken, rexp, uid: who.uid, login: who.login, sid: who.sid, gen: who.gen, cap: who.cap };
  const refreshMaxAge = Math.max(0, (Math.min(rexp, who.cap) - now) / 1000);
  res.headers.append(
    'Set-Cookie',
    serializeCookie(COOKIE_SESSION, await seal(ring, 'session', COOKIE_SESSION, s), {
      maxAge: SESSION_MAX_AGE,
      sameSite: 'Strict',
    }),
  );
  res.headers.append(
    'Set-Cookie',
    serializeCookie(COOKIE_REFRESH, await seal(ring, 'refresh', COOKIE_REFRESH, r), {
      maxAge: refreshMaxAge,
      sameSite: 'Strict',
    }),
  );
  return { exp };
}

function login(req: Request, env: Env, deps: AuthDeps, c: Creds): Promise<Response> {
  return (async () => {
    const asked = new URL(req.url).searchParams.get('returnTo') ?? '/';
    const returnTo = isSafeReturnTo(asked) ? asked : '/';
    const state = randomB64u(32);
    const verifier = randomB64u(32);
    const challenge = b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(verifier))));
    const url = new URL(`${env.GITHUB_WEB_ORIGIN}/login/oauth/authorize`);
    url.searchParams.set('client_id', c.id);
    url.searchParams.set('redirect_uri', `${env.APP_ORIGIN}/api/auth/callback`);
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    const payload = { state, verifier, returnTo, exp: deps.now() + OAUTH_MAX_AGE * 1000 };
    const res = new Response(null, { status: 302, headers: { Location: url.toString() } });
    res.headers.append(
      'Set-Cookie',
      serializeCookie(COOKIE_OAUTH, await seal(c.ring, 'oauth', COOKIE_OAUTH, payload), {
        maxAge: OAUTH_MAX_AGE,
        sameSite: 'Lax',
      }),
    );
    return res;
  })();
}

async function callback(req: Request, env: Env, deps: AuthDeps, c: Creds): Promise<Response> {
  const fail = (code: SigninCode) => clearCookies(signinRedirect(env, code), ['oauth']);
  const q = new URL(req.url).searchParams;
  const oauth = await openCookie(c.ring, req, 'oauth', COOKIE_OAUTH, parseOauthPayload);
  const state = q.get('state');
  if (!oauth || !state || !constantTimeEqual(state, oauth.state) || oauth.exp <= deps.now()) return fail('expired');
  if (q.get('error')) return fail('cancelled');
  const code = q.get('code');
  if (!code) return fail('failed');

  const r = await redeem(env, deps, c, {
    code,
    code_verifier: oauth.verifier,
    redirect_uri: `${env.APP_ORIGIN}/api/auth/callback`,
  });
  if (!r.ok) return fail(r.kind === 'misconfigured' ? 'unavailable' : 'failed');
  const user = await fetchUser(env, deps, r.t.accessToken);
  if (!user) return fail('failed');

  const now = deps.now();
  const res = new Response(null, { status: 303, headers: { Location: isSafeReturnTo(oauth.returnTo) ? oauth.returnTo : '/' } });
  await issueSession(c.ring, res, now, r.t, {
    uid: user.uid,
    login: user.login,
    sid: randomB64u(16),
    gen: 1,
    cap: now + REFRESH_CAP_MS,
  });
  return clearCookies(res, ['oauth']);
}

async function refresh(req: Request, env: Env, deps: AuthDeps, c: Creds, err: ErrFn): Promise<Response> {
  const reauth = () => withClearedSession(err(401, 'reauth', 'Please sign in again.'));
  const rt = await openCookie(c.ring, req, 'refresh', COOKIE_REFRESH, parseRefreshPayload);
  if (!rt) return reauth();
  // A tab still showing another account: refuse, and leave the cookies (the other tab's sign-in) alone.
  if (!uidMatches(req, rt.uid)) return err(401, 'signed_out', 'You are not signed in.');
  const now = deps.now();
  if (now >= rt.rexp || now >= rt.cap) return reauth();

  const cookies = readCookies(req);
  const hasAccess = cookies !== 'duplicate' && cookies.has(COOKIE_SESSION);
  const access = await openCookie(c.ring, req, 'session', COOKIE_SESSION, parseSessionPayload);
  if (hasAccess && (!access || access.uid !== rt.uid || access.sid !== rt.sid)) return reauth();

  const r = await redeem(env, deps, c, { grant_type: 'refresh_token', refresh_token: rt.rt });
  if (!r.ok) {
    // A six-month refresh token failing well inside its lifetime means it was already used.
    if (r.kind === 'github_error' && r.error === 'bad_refresh_token') {
      return withClearedSession(err(409, 'refresh_reused', 'Your sign-in was used somewhere else. Please sign in again.'));
    }
    if (r.kind === 'misconfigured') {
      return withClearedSession(err(400, 'app_misconfigured', 'Sign-in is not set up correctly on this site.'));
    }
    if (r.kind === 'github_error') return reauth();
    return err(502, 'upstream_error', 'GitHub could not be reached. Please try again.');
  }

  // The old refresh token is spent now, so never fail past this point: fall back rather than lock the user out.
  let login = access?.login;
  if (!login || login === UNKNOWN_LOGIN) {
    const user = await fetchUser(env, deps, r.t.accessToken);
    if (user && user.uid !== rt.uid) {
      await appDelete(env, deps, c, 'token', r.t.accessToken);
      return reauth();
    }
    login = user?.login ?? rt.login ?? UNKNOWN_LOGIN;
  }
  const gen = rt.gen + 1;
  const res = new Response(null, { status: 200 });
  const { exp } = await issueSession(c.ring, res, now, r.t, { uid: rt.uid, login, sid: rt.sid, gen, cap: rt.cap });
  // The uid lets the tab check the renewed sign-in is still the account it shows (F-6).
  const out = Response.json({ exp, gen, uid: rt.uid });
  for (const sc of res.headers.getSetCookie()) out.headers.append('Set-Cookie', sc);
  return out;
}

async function logout(req: Request, env: Env, deps: AuthDeps, c: Creds): Promise<Response> {
  const rt = await openCookie(c.ring, req, 'refresh', COOKIE_REFRESH, parseRefreshPayload);
  const access = await openCookie(c.ring, req, 'session', COOKIE_SESSION, parseSessionPayload);
  const now = deps.now();
  let token: string | null = null;
  if (rt && now < rt.rexp && now < rt.cap) {
    // Redeeming the refresh token once yields a fresh access token; revoking it ends the grant's session.
    const r = await redeem(env, deps, c, { grant_type: 'refresh_token', refresh_token: rt.rt });
    if (r.ok) token = r.t.accessToken;
  }
  if (!token && access && now < access.exp) token = access.at;
  if (token) await appDelete(env, deps, c, 'token', token);
  return withClearedSession(new Response(null, { status: 204 }));
}

/**
 * Deletes the grant, which ends Review-MD's access on every device. Always clears this browser's cookies, and answers
 * `{ revoked }`: true only when GitHub confirmed the delete with a 204 (F-7). Anything else (GitHub down or slow, no token
 * left to ask with) is false, and the app tells the person to check GitHub's settings themselves.
 */
async function logoutEverywhere(req: Request, env: Env, deps: AuthDeps, c: Creds): Promise<Response> {
  const done = (revoked: boolean) => withClearedSession(Response.json({ revoked }));
  const access = await openCookie(c.ring, req, 'session', COOKIE_SESSION, parseSessionPayload);
  const rt = await openCookie(c.ring, req, 'refresh', COOKIE_REFRESH, parseRefreshPayload);
  // A tab still showing another account: sign this browser out, but never revoke the account it did not mean (F-6).
  if ((access && !uidMatches(req, access.uid)) || (rt && !uidMatches(req, rt.uid))) return done(false);
  const now = deps.now();
  if (access && now < access.exp && (await appDelete(env, deps, c, 'grant', access.at)) === 204) return done(true);
  // The access token can be dead while the grant lives (a refresh elsewhere rotated it), so a refusal proves nothing:
  // try once more with a fresh token from the refresh cookie.
  if (rt && now < rt.rexp && now < rt.cap) {
    const r = await redeem(env, deps, c, { grant_type: 'refresh_token', refresh_token: rt.rt });
    if (r.ok && (await appDelete(env, deps, c, 'grant', r.t.accessToken)) === 204) return done(true);
  }
  return done(false);
}

async function session(req: Request, c: Creds, deps: AuthDeps, err: ErrFn): Promise<Response> {
  const s = await openCookie(c.ring, req, 'session', COOKIE_SESSION, parseSessionPayload);
  if (!s || deps.now() >= s.exp) return err(401, 'signed_out', 'You are not signed in.');
  return Response.json({ login: s.login, uid: s.uid, exp: s.exp, gen: s.gen });
}

/** Handles /api/auth/* and /api/session. The caller wraps the result in withApiHeaders. */
export async function handleAuth(
  req: Request,
  env: Env,
  deps: AuthDeps = defaultDeps,
  requestId: string = crypto.randomUUID(),
): Promise<Response> {
  const err: ErrFn = (status, code, message) => apiError(status, code, message, requestId);
  const { pathname } = new URL(req.url);
  const isNav = pathname === '/api/auth/login' || pathname === '/api/auth/callback';

  if (pathname.startsWith('/api/auth/')) {
    const key = req.headers.get('cf-connecting-ip') ?? 'unknown';
    const { success } = await env.AUTH_LIMITER.limit({ key });
    if (!success) {
      return isNav ? signinRedirect(env, 'busy') : err(429, 'rate_limited', 'Too many requests. Please wait a moment.');
    }
  }

  const ring = await loadKeyRing(env);
  if (!ring || !env.GITHUB_APP_CLIENT_ID || !env.GITHUB_APP_CLIENT_SECRET || !githubOriginsOk(env)) {
    if (isNav) return signinRedirect(env, 'unavailable');
    // Without the App nobody can be signed in, so the session probe answers like any signed-out visitor.
    if (pathname === '/api/session') return err(401, 'signed_out', 'You are not signed in.');
    return err(503, 'app_unavailable', 'Sign in with GitHub is not available on this site.');
  }
  const c: Creds = { id: env.GITHUB_APP_CLIENT_ID, secret: env.GITHUB_APP_CLIENT_SECRET, ring };

  const routes: Record<string, [string, () => Promise<Response>]> = {
    '/api/auth/login': ['GET', () => login(req, env, deps, c)],
    '/api/auth/callback': ['GET', () => callback(req, env, deps, c)],
    '/api/auth/refresh': ['POST', () => refresh(req, env, deps, c, err)],
    '/api/auth/logout': ['POST', () => logout(req, env, deps, c)],
    '/api/auth/logout-everywhere': ['POST', () => logoutEverywhere(req, env, deps, c)],
    '/api/session': ['GET', () => session(req, c, deps, err)],
  };
  const route = routes[pathname];
  if (!route) return err(404, 'not_found', 'Not found.');
  if (req.method !== route[0]) return err(405, 'method_not_allowed', 'That method is not allowed.');
  if (!isNav) {
    const bad = checkApiRequest(req, env, requestId);
    if (bad) return bad;
  }
  return route[1]();
}
