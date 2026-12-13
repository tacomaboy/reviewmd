export const COOKIE_SESSION = '__Host-rmd_s';
export const COOKIE_REFRESH = '__Host-rmd_r';
export const COOKIE_OAUTH = '__Host-rmd_oauth';

export type SessionPayload = { at: string; exp: number; uid: number; login: string; sid: string; gen: number };
/** `login` is absent from refresh cookies written before it was added. */
export type RefreshPayload = { rt: string; rexp: number; uid: number; login?: string; sid: string; gen: number; cap: number };

/**
 * Parses the Cookie header. A name that appears twice yields 'duplicate': a sibling subdomain
 * can toss its own cookie next to ours, so we refuse to guess which one is real.
 */
export function readCookies(req: Request): Map<string, string> | 'duplicate' {
  const out = new Map<string, string>();
  const header = req.headers.get('cookie');
  if (!header) return out;
  for (const part of header.split(';')) {
    const piece = part.trim();
    if (!piece) continue;
    const eq = piece.indexOf('=');
    if (eq <= 0) continue;
    const name = piece.slice(0, eq).trim();
    if (out.has(name)) return 'duplicate';
    out.set(name, piece.slice(eq + 1).trim());
  }
  return out;
}

/** Never sets Domain, which is what keeps `__Host-` cookies bound to this exact host. maxAge 0 clears. */
export function serializeCookie(
  name: string,
  value: string,
  o: { maxAge: number; sameSite: 'Strict' | 'Lax' },
): string {
  return `${name}=${value}; Max-Age=${Math.max(0, Math.floor(o.maxAge))}; Path=/; HttpOnly; Secure; SameSite=${o.sameSite}`;
}
