// What the page knows about the GitHub sign-in. The page never reads cookies: it asks the Worker.
import { clearPollWaits } from '../live/poller';
import { clearKeptText } from '../review/kept-text';
import { RecentPrs } from '../storage/recent-prs';
import { clearPrefs, type Mode, type UserKey } from '../storage/prefs';

export type Session = { login: string; uid: number; exp: number; gen: number };
export type SessionRead = { kind: 'in'; session: Session } | { kind: 'out' } | { kind: 'error' };

/** The header naming the GitHub account (numeric user id) a tab was loaded for. The Worker refuses ops for any other (F-6). */
export const UID_HEADER = 'X-RMD-Uid';

/** Every request to /api/* carries this; the Worker refuses the rest. */
const apiHeaders = (json: boolean): Record<string, string> => (json ? { 'X-ReviewMD': '1', 'Content-Type': 'application/json' } : { 'X-ReviewMD': '1' });
const callFetch = (f: typeof fetch | undefined, url: string, init: RequestInit) => (f ?? ((u, i) => globalThis.fetch(u, i)))(url, init);

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** 200 is signed in, 401 is signed out. Anything else (or a network error) is "could not check": never treated as signed out. */
export async function readSession(f?: typeof fetch): Promise<SessionRead> {
  try {
    const res = await callFetch(f, '/api/session', { headers: apiHeaders(false), credentials: 'same-origin' });
    if (res.status === 401) return { kind: 'out' };
    if (res.status !== 200) return { kind: 'error' };
    const b: unknown = await res.json();
    if (isRecord(b) && typeof b['login'] === 'string' && typeof b['uid'] === 'number' && typeof b['exp'] === 'number' && typeof b['gen'] === 'number') {
      return { kind: 'in', session: { login: b['login'], uid: b['uid'], exp: b['exp'], gen: b['gen'] } };
    }
    return { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

/** Whether "Sign in with GitHub" can be offered, and the app's name (for its install page). Any failure means no. */
export async function readConfig(f?: typeof fetch): Promise<{ githubApp: boolean; appSlug: string | null }> {
  const none = { githubApp: false, appSlug: null };
  try {
    const res = await callFetch(f, '/api/config', { headers: apiHeaders(false), credentials: 'same-origin' });
    if (res.status !== 200) return none;
    const b: unknown = await res.json();
    if (!isRecord(b) || b['githubApp'] !== true) return none;
    return { githubApp: true, appSlug: typeof b['appSlug'] === 'string' ? b['appSlug'] : null };
  } catch {
    return none;
  }
}

/** `extra` adds headers of our own (X-RMD-Uid); it can never drop X-ReviewMD or the JSON type. */
export async function postJson(f: typeof fetch | undefined, url: string, body: string = '{}', extra: Record<string, string> = {}): Promise<Response> {
  return callFetch(f, url, { method: 'POST', headers: { ...extra, ...apiHeaders(true) }, credentials: 'same-origin', body });
}

/**
 * `done`: the Worker ended the sign-in (and, for logout-everywhere, GitHub confirmed Review-MD's access is gone).
 * `not_revoked`: signed out here, but GitHub did not confirm removing the access everywhere (F-7).
 * `unreachable`: no answer from the Worker. The caller clears local data in every case.
 */
export type SignOutResult = 'done' | 'not_revoked' | 'unreachable';

/** `uid`: the account this tab shows, so the Worker never revokes another account's access by mistake (F-6). */
export async function sendSignOut(kind: 'logout' | 'logout-everywhere', f?: typeof fetch, uid?: number): Promise<SignOutResult> {
  let res: Response;
  try {
    res = await postJson(f, `/api/auth/${kind}`, '{}', uid === undefined ? {} : { [UID_HEADER]: String(uid) });
  } catch {
    return 'unreachable';
  }
  if (!res.ok) return 'unreachable';
  if (kind === 'logout') return 'done';
  try {
    const b: unknown = await res.json();
    return isRecord(b) && b['revoked'] === true ? 'done' : 'not_revoked';
  } catch {
    return 'not_revoked';
  }
}

export const userKeyFor = (mode: Mode, uid?: number): UserKey => (mode === 'vault' ? 'vault' : `gh:${uid}`);

/** Everything the app stored about this user. The theme is device-level and stays. */
export function clearUserData(userKey: UserKey): void {
  RecentPrs.clear(userKey);
  clearPrefs(userKey);
  clearPollWaits(userKey);
  clearPollWaits('anon'); // a poll started before the user was known; it names the PR too
  clearKeptText(userKey); // F-15: comment text kept in this tab
}

const NOTICES: Record<string, string> = {
  cancelled: 'Sign-in was cancelled. You can try again.',
  expired: 'That sign-in took too long. Please try again.',
  failed: "GitHub couldn't sign you in. Please try again.",
  unavailable: "Signing in with GitHub isn't available on this site right now.",
  busy: 'Lots of people are signing in. Please wait a moment and try again.',
};

/** A plain sentence for a `?signin=` code; unknown values are ignored. */
export function signinNotice(code: string | null): string | null {
  return code !== null && Object.hasOwn(NOTICES, code) ? NOTICES[code]! : null;
}

/** Removes `?signin=` from the address (keeping the path, other parameters and the hash) and returns what it held. */
export function stripSigninParam(): string | null {
  const url = new URL(location.href);
  const code = url.searchParams.get('signin');
  if (code === null) return null;
  url.searchParams.delete('signin');
  history.replaceState(history.state, '', url.pathname + url.search + url.hash);
  return code;
}
