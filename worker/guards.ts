import type { Env } from './config';
import { readCookies } from './cookies';
import { apiError } from './headers';

/**
 * The checks every non-navigation /api request must pass. Returns the error response, or null if fine.
 * A same-origin GET fetch carries no Origin header in browsers, so for GET a missing Origin is accepted
 * when `Sec-Fetch-Site: same-origin` is present (page scripts cannot forge that header).
 */
export function checkApiRequest(req: Request, env: Env): Response | null {
  const forbidden = () => apiError(403, 'forbidden', 'This request was not allowed.');
  const origin = req.headers.get('origin');
  const site = req.headers.get('sec-fetch-site');
  if (origin !== null) {
    if (origin !== env.APP_ORIGIN) return forbidden();
  } else if (!(req.method === 'GET' && site === 'same-origin')) {
    return forbidden();
  }
  if (req.headers.get('x-reviewmd') !== '1') return forbidden();
  if (site !== null && site !== 'same-origin') return forbidden();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const ct = (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (ct !== 'application/json') return apiError(415, 'unsupported_media_type', 'This request was not allowed.');
  }
  if (readCookies(req) === 'duplicate') return apiError(400, 'bad_request', 'The request was not valid.');
  return null;
}
