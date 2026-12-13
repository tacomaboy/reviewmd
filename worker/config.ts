import { loadKeyRing } from './seal';

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_SLUG?: string;
  SESSION_KEY?: string;
  SESSION_KEY_PREVIOUS?: string;
  GITHUB_API_ORIGIN: string;
  GITHUB_WEB_ORIGIN: string;
  APP_ORIGIN: string;
  VAULT_ORIGIN: string;
  AUTH_LIMITER: RateLimiter;
  PROXY_LIMITER: RateLimiter;
  WRITE_LIMITER: RateLimiter;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function parseOrigin(v: string | undefined): URL | null {
  try { return new URL(v ?? ''); } catch { return null; }
}

/**
 * Tokens and the App's client secret go to the GitHub origins, so both must be https.
 * Plain http to a loopback host is allowed only when the app itself runs on loopback (local dev and e2e).
 */
export function githubOriginsOk(env: Pick<Env, 'GITHUB_API_ORIGIN' | 'GITHUB_WEB_ORIGIN' | 'APP_ORIGIN'>): boolean {
  const app = parseOrigin(env.APP_ORIGIN);
  const appLoopback = app !== null && LOOPBACK.has(app.hostname);
  return [env.GITHUB_API_ORIGIN, env.GITHUB_WEB_ORIGIN].every((o) => {
    const u = parseOrigin(o);
    if (!u) return false;
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && LOOPBACK.has(u.hostname) && appLoopback;
  });
}

/**
 * Tells the page whether "Sign in with GitHub" is available on this deployment. The session keys get the same check
 * sign-in itself uses (loadKeyRing), so the button is never offered when every click would fail.
 */
export async function handleConfig(env: Env): Promise<Response> {
  const githubApp = Boolean(
    env.GITHUB_APP_CLIENT_ID && env.GITHUB_APP_CLIENT_SECRET && env.GITHUB_APP_SLUG && githubOriginsOk(env) &&
      (await loadKeyRing(env)),
  );
  return Response.json({
    githubApp,
    appSlug: githubApp ? env.GITHUB_APP_SLUG! : null,
    vaultOrigin: env.VAULT_ORIGIN,
  });
}
