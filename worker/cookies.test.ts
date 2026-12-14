import { describe, expect, test } from 'vitest';
import { readCookies, serializeCookie } from './cookies';

const req = (cookie?: string) =>
  new Request('https://app.example/api/x', cookie === undefined ? {} : { headers: { cookie } });

describe('readCookies', () => {
  test('parses a Cookie header', () => {
    const m = readCookies(req('a=1; b=two=2;  c=3'));
    expect(m).toEqual(new Map([['a', '1'], ['b', 'two=2'], ['c', '3']]));
  });

  test('no header gives an empty map', () => {
    expect(readCookies(req())).toEqual(new Map());
  });

  test('duplicate cookie names → "duplicate"', () => {
    expect(readCookies(req('__Host-rmd_s=a; x=1; __Host-rmd_s=b'))).toBe('duplicate');
  });
});

describe('serializeCookie', () => {
  test('never emits Domain and always HttpOnly Secure Path=/', () => {
    const c = serializeCookie('__Host-rmd_s', 'v', { maxAge: 28800, sameSite: 'Strict' });
    expect(c).toBe('__Host-rmd_s=v; Max-Age=28800; Path=/; HttpOnly; Secure; SameSite=Strict');
    expect(c.toLowerCase()).not.toContain('domain');
  });

  test('supports Lax and clearing', () => {
    const c = serializeCookie('__Host-rmd_oauth', '', { maxAge: 0, sameSite: 'Lax' });
    expect(c).toContain('Max-Age=0');
    expect(c).toContain('SameSite=Lax');
    expect(c).toContain('HttpOnly; Secure');
  });
});
