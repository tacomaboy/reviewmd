/// <reference lib="dom" />
import type { BrowserContext } from '@playwright/test';
import type { MockGitHub } from '../mock-github/handlers.ts';

/**
 * Mode 1 (your own key): the vault frame talks to api.github.com straight from the browser, so the whole browser
 * context is pointed at the in-process mock. Anything else on github.com or its image host is refused, so a stray
 * request fails loudly instead of reaching the network.
 */
export async function routeMockGitHub(context: BrowserContext, mock: MockGitHub): Promise<void> {
  await context.route(/github(usercontent)?\.com/, (route) => route.abort());
  // Routes added later win, so this takes api.github.com's requests.
  await context.route('https://api.github.com/**', async (route) => {
    const req = route.request();
    const cors = {
      'access-control-allow-origin': '*', 'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-expose-headers': '*',
    };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const body = req.postDataBuffer();
    const res = await mock.handle(new Request(req.url(), { method: req.method(), headers: await req.allHeaders(), body: body ? new Uint8Array(body) : undefined }));
    return route.fulfill({ status: res.status, headers: { ...Object.fromEntries(res.headers), ...cors }, body: Buffer.from(await res.arrayBuffer()) });
  });
}
