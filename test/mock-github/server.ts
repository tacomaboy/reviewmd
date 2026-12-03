// Test-only. Serves the mock GitHub on port 5199 for the end-to-end run, where the Worker's GitHub origins point at it.
// Also answers /__health (for Playwright) and /__requests (what the mock has seen, for specs to assert on).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { MOCK_GITHUB_PORT } from './app.ts';
import { createMockGitHub } from './handlers.ts';

const mock = createMockGitHub();

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(`http://${req.headers.host ?? `localhost:${MOCK_GITHUB_PORT}`}${req.url ?? '/'}`, {
    method: req.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined, redirect: 'manual',
  });
}

async function respond(req: IncomingMessage, out: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  if (path === '/__health') { out.writeHead(200, { 'content-type': 'text/plain' }).end('ok'); return; }
  if (path === '/__requests') {
    if (req.method === 'DELETE') mock.reset();
    out.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.method === 'DELETE' ? [] : mock.requests));
    return;
  }
  const res = await mock.handle(await toRequest(req));
  const headers: Record<string, string | string[]> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  out.writeHead(res.status, headers).end(Buffer.from(await res.arrayBuffer()));
}

// Loopback only, on both address families: "localhost" can resolve to either, depending on who is asking.
function listen(host: string): Server {
  const server = createServer((req, out) => { void respond(req, out).catch(() => { out.writeHead(500).end(); }); });
  server.on('error', (e: NodeJS.ErrnoException) => {
    // IPv6 may be switched off; that is fine as long as the IPv4 side is up.
    if (host === '::1' && (e.code === 'EADDRNOTAVAIL' || e.code === 'EAFNOSUPPORT')) return;
    console.error(`mock GitHub could not listen on ${host}:${MOCK_GITHUB_PORT} (${e.code ?? 'error'})`);
    process.exit(1);
  });
  server.listen(MOCK_GITHUB_PORT, host);
  return server;
}

listen('127.0.0.1');
listen('::1');
console.log(`mock GitHub listening on http://localhost:${MOCK_GITHUB_PORT}`);
