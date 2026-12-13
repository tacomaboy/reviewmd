import type { RefreshPayload, SessionPayload } from './cookies';

export type OauthPayload = { state: string; verifier: string; returnTo: string; exp: number };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** `unseal` returns whatever JSON decrypts. These check the shape; null means treat the visitor as signed out. */
export function parseSessionPayload(v: unknown): SessionPayload | null {
  if (!isObj(v)) return null;
  const { at, exp, uid, login, sid, gen } = v;
  if (!str(at) || !num(exp) || !num(uid) || !str(login) || !str(sid) || !num(gen)) return null;
  return { at, exp, uid, login, sid, gen };
}

export function parseRefreshPayload(v: unknown): RefreshPayload | null {
  if (!isObj(v)) return null;
  const { rt, rexp, uid, login, sid, gen, cap } = v;
  if (!str(rt) || !num(rexp) || !num(uid) || !str(sid) || !num(gen) || !num(cap)) return null;
  if (login !== undefined && !str(login)) return null;
  return login === undefined ? { rt, rexp, uid, sid, gen, cap } : { rt, rexp, uid, login, sid, gen, cap };
}

export function parseOauthPayload(v: unknown): OauthPayload | null {
  if (!isObj(v)) return null;
  const { state, verifier, returnTo, exp } = v;
  if (typeof state !== 'string' || typeof verifier !== 'string' || typeof returnTo !== 'string' || !num(exp)) {
    return null;
  }
  return { state, verifier, returnTo, exp };
}
