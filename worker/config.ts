export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_SLUG?: string;
  SESSION_KEY?: string;
  SESSION_KEY_PREVIOUS?: string;
  SESSION_KID?: string;
  GITHUB_API_ORIGIN: string;
  GITHUB_WEB_ORIGIN: string;
  APP_ORIGIN: string;
  VAULT_ORIGIN: string;
  AUTH_LIMITER: RateLimiter;
  PROXY_LIMITER: RateLimiter;
  WRITE_LIMITER: RateLimiter;
}

/** Tells the page whether "Sign in with GitHub" is available on this deployment. */
export function handleConfig(env: Env): Response {
  const githubApp = Boolean(
    env.GITHUB_APP_CLIENT_ID && env.GITHUB_APP_CLIENT_SECRET && env.GITHUB_APP_SLUG && env.SESSION_KEY,
  );
  return Response.json({
    githubApp,
    appSlug: githubApp ? env.GITHUB_APP_SLUG! : null,
    vaultOrigin: env.VAULT_ORIGIN,
  });
}
