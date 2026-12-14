import { handleAuth } from './auth';
import { handleConfig, type Env } from './config';
import { handleCspReport } from './csp-report';
import { checkApiRequest } from './guards';
import { apiError, withApiHeaders } from './headers';
import { handleProxy } from './proxy';

export default {
  async fetch(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const started = Date.now();
    const requestId = crypto.randomUUID();
    const { pathname } = new URL(req.url);

    const info: { op?: string } = {};
    let kind = 'unknown';
    let res: Response;
    try {
      if (pathname === '/api/config') {
        kind = 'config';
        // The same request checks as every other /api route (spec 9.1 item 7); only /api/csp-report is exempt.
        const blocked = checkApiRequest(req, env, requestId);
        if (blocked) res = blocked;
        else if (req.method !== 'GET') res = apiError(405, 'method_not_allowed', 'This request was not allowed.', requestId);
        else res = await handleConfig(env);
      } else if (pathname.startsWith('/api/auth/') || pathname === '/api/session') {
        kind = 'auth';
        res = await handleAuth(req, env, undefined, requestId);
      } else if (pathname === '/api/gh/op') {
        kind = 'gh-op';
        res = await handleProxy(req, env, requestId, undefined, info);
      } else if (pathname === '/api/csp-report') {
        kind = 'csp-report';
        res = handleCspReport(req, requestId);
      } else {
        res = apiError(404, 'not_found', 'Not found.', requestId);
      }
    } catch {
      res = apiError(500, 'internal_error', 'Something went wrong.', requestId);
    }
    res = withApiHeaders(res);

    // The only thing ever logged: no paths, query strings, bodies or tokens.
    console.log(
      JSON.stringify({ requestId, kind, ...(info.op ? { op: info.op } : {}), status: res.status, ms: Date.now() - started }),
    );
    return res;
  },
};
