// Light, dark, or follow the system. The choice is device-level (§8.4, R74): it applies before sign-in and survives sign-out.
export type Theme = 'light' | 'dark' | 'system';
export const THEME_KEY = 'rmd:theme';

type MediaDeps = { matchMedia?: (q: string) => MediaQueryList };

const isTheme = (x: unknown): x is Theme => x === 'light' || x === 'dark' || x === 'system';

export function loadTheme(storage?: Storage): Theme {
  try {
    const v = (storage ?? localStorage).getItem(THEME_KEY);
    return isTheme(v) ? v : 'system';
  } catch {
    return 'system';
  }
}

export function saveTheme(t: Theme, storage?: Storage): void {
  try {
    (storage ?? localStorage).setItem(THEME_KEY, t);
  } catch {
    /* storage unavailable: the choice just will not persist */
  }
}

let stopFollowing: (() => void) | null = null;

/** Sets `data-theme="light|dark"` on <html>. `system` follows the OS setting, including later changes. */
export function applyTheme(t: Theme, deps: MediaDeps = {}): void {
  stopFollowing?.();
  stopFollowing = null;
  const root = document.documentElement;
  if (t !== 'system') {
    root.setAttribute('data-theme', t);
    return;
  }
  const mq = (deps.matchMedia ?? ((q) => window.matchMedia(q)))('(prefers-color-scheme: dark)');
  const sync = () => root.setAttribute('data-theme', mq.matches ? 'dark' : 'light');
  sync();
  mq.addEventListener('change', sync);
  stopFollowing = () => mq.removeEventListener('change', sync);
}
