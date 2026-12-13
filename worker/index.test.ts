import { describe, expect, test, vi } from 'vitest';
import worker from './index';
import type { Env } from './config';

const env = {
  APP_ORIGIN: 'https://app.example',
  AUTH_LIMITER: { limit: async () => ({ success: true }) },
} as unknown as Env;

describe('worker fetch', () => {
  test('the requestId in an error body is the one that was logged', async () => {
    for (const [method, path] of [
      ['POST', '/api/auth/refresh'], // refused by the request guard
      ['GET', '/api/session'], // 401 from the auth handler
      ['GET', '/api/nope'], // 404 from index
    ] as const) {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const res = await worker.fetch(new Request('https://app.example' + path, { method }), env, {} as ExecutionContext);
      const body = (await res.json()) as { requestId: string };
      const logged = JSON.parse(log.mock.calls[0]![0] as string) as { requestId: string };
      log.mockRestore();
      expect(body.requestId, path).toBe(logged.requestId);
    }
  });
});

describe('CSP reports', () => {
  const address = 'https://app.example/api/csp-report?private=example';
  const fetchReport = (req: Request) => worker.fetch(req, env, {} as ExecutionContext);

  test.each(['application/csp-report', 'Application/Reports+JSON; charset=utf-8'])('drops %s without reading its body', async (type) => {
    const pull = vi.fn(() => { throw new Error('A report body must never be read'); });
    const cancel = vi.fn();
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const init = { method: 'POST', headers: { 'Content-Type': type, 'User-Agent': 'private-agent' }, body, duplex: 'half' };
      const res = await fetchReport(new Request(address, init));
      expect(res.status).toBe(204);
      expect(res.body).toBeNull();
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
      res.headers.forEach((_value, name) => expect(name).not.toMatch(/^access-control-/i));
      expect(pull).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledOnce();
      expect(JSON.parse(log.mock.calls[0]![0] as string)).toEqual({
        kind: 'csp-report', status: 204, requestId: expect.any(String), ms: expect.any(Number),
      });
    } finally {
      log.mockRestore();
    }
  });

  test.each([
    ['GET', 'application/csp-report', 405, 'method_not_allowed'],
    ['OPTIONS', 'application/reports+json', 405, 'method_not_allowed'],
    ['POST', 'application/json', 415, 'unsupported_media_type'],
    ['POST', '', 415, 'unsupported_media_type'],
  ])('rejects %s with content type %s', async (method, type, status, code) => {
    const res = await fetchReport(new Request(address, { method, headers: { 'Content-Type': type } }));
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code, requestId: expect.any(String) });
    res.headers.forEach((_value, name) => expect(name).not.toMatch(/^access-control-/i));
  });
});
