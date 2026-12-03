import { handleAuth } from './auth';
import { handleConfig, type Env } from './config';
import { apiError, withApiHeaders } from './headers';

export default {
  async fetch(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const started = Date.now();
    const requestId = crypto.randomUUID();
    const { pathname } = new URL(req.url);

    let kind = 'unknown';
    let res: Response;
    try {
      if (pathname === '/api/config') {
        kind = 'config';
        res = handleConfig(env);
      } else if (pathname.startsWith('/api/auth/') || pathname === '/api/session') {
        kind = 'auth';
        res = await handleAuth(req, env, undefined, requestId);
      } else {
        res = apiError(404, 'not_found', 'Not found.', requestId);
      }
    } catch {
      res = apiError(500, 'internal_error', 'Something went wrong.', requestId);
    }
    res = withApiHeaders(res);

    // The only thing ever logged: no paths, query strings, bodies or tokens.
    console.log(JSON.stringify({ requestId, kind, status: res.status, ms: Date.now() - started }));
    return res;
  },
};
