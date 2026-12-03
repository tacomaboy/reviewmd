// @vitest-environment happy-dom
import { beforeEach, describe, expect, test } from 'vitest';
import { clearPrefs, getMode, getPrefs, isUserKey, setMode, setPrefs } from './prefs';

beforeEach(() => localStorage.clear());

describe('prefs', () => {
  test('user keys are gh:<digits> or vault, nothing else', () => {
    expect(isUserKey('gh:123')).toBe(true);
    expect(isUserKey('vault')).toBe(true);
    for (const bad of ['gh:', 'gh:1x', 'gh:-1', 'vault2', '', 'gh:1:2', '../x']) expect(isUserKey(bad)).toBe(false);
  });

  test('defaults, set, get, clear', () => {
    expect(getPrefs('gh:1')).toEqual({ showResolved: false });
    setPrefs('gh:1', { showResolved: true });
    expect(getPrefs('gh:1')).toEqual({ showResolved: true });
    expect(getPrefs('gh:2')).toEqual({ showResolved: false });
    expect(localStorage.getItem('rmd:prefs:gh:1')).toBe('{"showResolved":true}');
    clearPrefs('gh:1');
    expect(localStorage.getItem('rmd:prefs:gh:1')).toBeNull();
  });

  test('corrupt or wrong-shaped values reset that key and never throw', () => {
    for (const bad of ['{nope', '[]', 'null', '"x"', '{"showResolved":"yes"}']) {
      localStorage.setItem('rmd:prefs:gh:1', bad);
      expect(getPrefs('gh:1')).toEqual({ showResolved: false });
      expect(localStorage.getItem('rmd:prefs:gh:1')).toBeNull();
    }
  });

  test('extra fields are dropped', () => {
    localStorage.setItem('rmd:prefs:vault', JSON.stringify({ showResolved: true, token: 'secret' }));
    expect(getPrefs('vault')).toEqual({ showResolved: true });
  });

  test('an invalid user key is ignored: nothing is written', () => {
    setPrefs('../evil', { showResolved: true });
    expect(localStorage.length).toBe(0);
    expect(getPrefs('../evil')).toEqual({ showResolved: false });
  });

  test('mode is device-level and validated', () => {
    expect(getMode()).toBeNull();
    setMode('vault');
    expect(localStorage.getItem('rmd:mode')).toBe('vault');
    expect(getMode()).toBe('vault');
    setMode('worker');
    expect(getMode()).toBe('worker');
    localStorage.setItem('rmd:mode', 'other');
    expect(getMode()).toBeNull();
    expect(localStorage.getItem('rmd:mode')).toBeNull();
    setMode('vault'); setMode(null);
    expect(getMode()).toBeNull();
  });
});
