// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { applyTheme, loadTheme, saveTheme, THEME_KEY } from './theme';

type Listener = () => void;
function fakeMedia(initialDark: boolean) {
  let dark = initialDark;
  const listeners = new Set<Listener>();
  const mql = {
    get matches() { return dark; },
    addEventListener: (_: string, l: Listener) => { listeners.add(l); },
    removeEventListener: (_: string, l: Listener) => { listeners.delete(l); },
  };
  return { matchMedia: () => mql as unknown as MediaQueryList, set(v: boolean) { dark = v; [...listeners].forEach((l) => l()); }, count: () => listeners.size };
}
const attr = () => document.documentElement.getAttribute('data-theme');

beforeEach(() => { localStorage.clear(); document.documentElement.removeAttribute('data-theme'); });
afterEach(() => applyTheme('light', { matchMedia: fakeMedia(false).matchMedia })); // drops any listener

describe('theme', () => {
  test('light and dark set data-theme on <html>', () => {
    const m = fakeMedia(true);
    applyTheme('dark', m);
    expect(attr()).toBe('dark');
    applyTheme('light', m);
    expect(attr()).toBe('light');
  });

  test('system follows the media query and its change event, and stops following when replaced', () => {
    const m = fakeMedia(false);
    applyTheme('system', m);
    expect(attr()).toBe('light');
    m.set(true);
    expect(attr()).toBe('dark');
    m.set(false);
    expect(attr()).toBe('light');
    expect(m.count()).toBe(1);
    applyTheme('dark', m);
    expect(m.count()).toBe(0);
    m.set(false);
    expect(attr()).toBe('dark');
  });

  test('applying system twice keeps one listener', () => {
    const m = fakeMedia(false);
    applyTheme('system', m); applyTheme('system', m);
    expect(m.count()).toBe(1);
  });

  test('saved in the device-level key; unreadable values mean system', () => {
    expect(loadTheme()).toBe('system');
    saveTheme('dark');
    expect(localStorage.getItem(THEME_KEY)).toBe('dark');
    expect(loadTheme()).toBe('dark');
    for (const bad of ['purple', '', '"dark"', '{"a":1}']) { localStorage.setItem(THEME_KEY, bad); expect(loadTheme()).toBe('system'); }
  });

  test('storage that throws is survived', () => {
    const broken = { getItem() { throw new Error('no'); }, setItem() { throw new Error('no'); } } as unknown as Storage;
    expect(loadTheme(broken)).toBe('system');
    expect(() => saveTheme('dark', broken)).not.toThrow();
  });
});
