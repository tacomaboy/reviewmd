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
