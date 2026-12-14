// localStorage only (§8.4). Never a token, a session, a login beyond the user key, or a GitHub response.
// Everything is parsed defensively: a corrupt or wrong-shaped value resets that key and never throws.

/** `gh:<GitHub user id>` in the GitHub sign-in, `vault` for your own key. Also the only shapes allowed in a storage key. */
export type UserKey = string;
export type Mode = 'worker' | 'vault';
export type Prefs = { showResolved: boolean };

export const isUserKey = (x: unknown): x is UserKey => typeof x === 'string' && (x === 'vault' || /^gh:[0-9]{1,15}$/.test(x));

const MODE_KEY = 'rmd:mode';
const DEFAULTS: Prefs = { showResolved: false };

export function readJson(key: string, storage?: Storage): unknown {
  try {
    // Inside the try: reading a denied `localStorage` throws.
    const s = storage ?? localStorage;
    const raw = s.getItem(key);
    if (raw === null) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      s.removeItem(key);
      return undefined;
    }
  } catch {
    return undefined;
  }
}

export function writeJson(key: string, value: unknown, storage?: Storage): void {
  try {
    (storage ?? localStorage).setItem(key, JSON.stringify(value));
  } catch {
    /* full or unavailable: skip */
  }
}

export function removeKey(key: string, storage?: Storage): void {
  try {
    (storage ?? localStorage).removeItem(key);
  } catch {
    /* nothing to do */
  }
}

export function getPrefs(userKey: UserKey, storage?: Storage): Prefs {
  if (!isUserKey(userKey)) return { ...DEFAULTS };
  const key = `rmd:prefs:${userKey}`;
  const v = readJson(key, storage);
  if (v === undefined) return { ...DEFAULTS };
  if (typeof v === 'object' && v !== null && !Array.isArray(v) && typeof (v as Record<string, unknown>)['showResolved'] === 'boolean') {
    return { showResolved: (v as Prefs).showResolved };
  }
  removeKey(key, storage);
  return { ...DEFAULTS };
}

export function setPrefs(userKey: UserKey, p: Prefs, storage?: Storage): void {
  if (isUserKey(userKey)) writeJson(`rmd:prefs:${userKey}`, { showResolved: p.showResolved === true }, storage);
}

export function clearPrefs(userKey: UserKey, storage?: Storage): void {
  if (isUserKey(userKey)) removeKey(`rmd:prefs:${userKey}`, storage);
}

/** Device-level: which way this browser signs in. */
export function getMode(storage?: Storage): Mode | null {
  try {
    const s = storage ?? localStorage;
    const v = s.getItem(MODE_KEY);
    if (v === 'worker' || v === 'vault') return v;
    if (v !== null) s.removeItem(MODE_KEY);
  } catch {
    /* unavailable */
  }
  return null;
}

export function setMode(m: Mode | null, storage?: Storage): void {
  if (m === null) removeKey(MODE_KEY, storage);
  else {
    try {
      (storage ?? localStorage).setItem(MODE_KEY, m);
    } catch {
      /* skip */
    }
  }
}
