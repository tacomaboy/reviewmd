import { describe, expect, test } from 'vitest';
import { checkApiRequest } from './guards';
import type { Env } from './config';

const env = { APP_ORIGIN: 'https://app.example' } as Env;
const mk = (method: string, h: Record<string, string> = {}) =>
  new Request('https://app.example/api/x', {
    method,
    headers: {
      Origin: 'https://app.example',
      'X-ReviewMD': '1',
      ...(method === 'GET' || method === 'HEAD' ? {} : { 'Content-Type': 'application/json' }),
      ...h,
    },
  });

describe('checkApiRequest', () => {
  test('passes a good request', () => {
    expect(checkApiRequest(mk('POST'), env)).toBeNull();
    expect(checkApiRequest(mk('GET', { 'Sec-Fetch-Site': 'same-origin' }), env)).toBeNull();
  });

  test('rejects wrong or missing origin, header, cross-site fetch metadata', () => {
    expect(checkApiRequest(mk('POST', { Origin: 'https://evil.example' }), env)?.status).toBe(403);
    expect(checkApiRequest(mk('POST', { Origin: 'https://app.example/' }), env)?.status).toBe(403);
    expect(checkApiRequest(mk('POST', { 'X-ReviewMD': '2' }), env)?.status).toBe(403);
    expect(checkApiRequest(mk('POST', { 'Sec-Fetch-Site': 'same-site' }), env)?.status).toBe(403);
    const noOrigin = new Request('https://app.example/api/x', {
      method: 'POST',
      headers: { 'X-ReviewMD': '1', 'Content-Type': 'application/json' },
    });
    expect(checkApiRequest(noOrigin, env)?.status).toBe(403);
  });

  test('a same-origin GET without Origin is accepted only with Sec-Fetch-Site: same-origin', () => {
    const base = { 'X-ReviewMD': '1' };
    expect(checkApiRequest(new Request('https://app.example/api/x', { headers: base }), env)?.status).toBe(403);
    expect(
      checkApiRequest(
        new Request('https://app.example/api/x', { headers: { ...base, 'Sec-Fetch-Site': 'same-origin' } }),
        env,
      ),
    ).toBeNull();
  });

  test('a same-origin HEAD without Origin is accepted only with Sec-Fetch-Site: same-origin', () => {
    const head = (h: Record<string, string>) =>
      new Request('https://app.example/api/x', { method: 'HEAD', headers: { 'X-ReviewMD': '1', ...h } });
    expect(checkApiRequest(head({}), env)?.status).toBe(403);
    expect(checkApiRequest(head({ 'Sec-Fetch-Site': 'same-origin' }), env)).toBeNull();
  });

  test('non-GET needs application/json', () => {
    expect(checkApiRequest(mk('POST', { 'Content-Type': 'text/plain' }), env)?.status).toBe(415);
  });

  test('duplicate cookie names → 400', () => {
    expect(checkApiRequest(mk('POST', { Cookie: 'a=1; a=2' }), env)?.status).toBe(400);
  });
});
