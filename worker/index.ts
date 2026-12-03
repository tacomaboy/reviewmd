import { handleConfig, type Env } from './config';

function errorResponse(status: number, code: string, message: string, requestId: string): Response {
  return Response.json({ code, message, requestId }, { status });
}

export default {
  async fetch(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const started = Date.now();
    const requestId = crypto.randomUUID();
    const { pathname } = new URL(req.url);

    let kind = 'unknown';
    let res: Response;
    if (pathname === '/api/config') {
      kind = 'config';
      res = handleConfig(env);
    } else {
      res = errorResponse(404, 'not_found', 'Not found.', requestId);
    }

    // The only thing ever logged: no paths, query strings, bodies or tokens.
    console.log(JSON.stringify({ requestId, kind, status: res.status, ms: Date.now() - started }));
    return res;
  },
};
