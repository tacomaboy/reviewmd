import { describe, expect, test } from 'vitest';
import { apiError, withApiHeaders } from './headers';

describe('withApiHeaders', () => {
  test('rebuilds headers, keeps only Set-Cookie and Location, never CORS', () => {
    const h = new Headers({
      'Access-Control-Allow-Origin': '*',
      'X-Secret': 'x',
      'Content-Type': 'text/html',
      Location: '/a',
    });
    h.append('Set-Cookie', 'a=1');
    h.append('Set-Cookie', 'b=2');
    const out = withApiHeaders(new Response('{}', { status: 303, headers: h }));
    expect(out.status).toBe(303);
    expect(out.headers.get('content-type')).toBe('application/json');
    expect(out.headers.get('content-disposition')).toBe('attachment');
    expect(out.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(out.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(out.headers.get('x-content-type-options')).toBe('nosniff');
    expect(out.headers.get('cache-control')).toBe('no-store');
    expect(out.headers.get('referrer-policy')).toBe('no-referrer');
    expect(out.headers.get('location')).toBe('/a');
    expect(out.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(out.headers.get('access-control-allow-origin')).toBeNull();
    expect(out.headers.get('x-secret')).toBeNull();
  });
});

describe('withApiHeaders and Link', () => {
  test('keeps a Link header of at most 2,048 characters, the stream op\'s next page (F-1)', () => {
    const link = '<https://api.github.com/repositories/1/pulls/1/files?page=2>; rel="next"';
    expect(withApiHeaders(new Response('[]', { headers: { link } })).headers.get('link')).toBe(link);
    const edge = `<https://x/${'a'.repeat(2048 - 24)}>; rel="next"`;
    expect(edge).toHaveLength(2048);
    expect(withApiHeaders(new Response('[]', { headers: { link: edge } })).headers.get('link')).toBe(edge);
  });

  test('drops a longer Link header', () => {
    const long = `<https://x/${'a'.repeat(2048 - 23)}>; rel="next"`;
    expect(long).toHaveLength(2049);
    expect(withApiHeaders(new Response('[]', { headers: { link: long } })).headers.get('link')).toBeNull();
  });
});

describe('apiError', () => {
  test('is { code, message, requestId }', async () => {
    const res = apiError(404, 'not_found', 'Not found.');
    expect(res.status).toBe(404);
    const b = (await res.json()) as Record<string, string>;
    expect(Object.keys(b).sort()).toEqual(['code', 'message', 'requestId']);
    expect(b['requestId']).toMatch(/^[0-9a-f-]{36}$/);
  });
});
