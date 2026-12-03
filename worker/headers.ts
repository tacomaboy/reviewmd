/** `{ code, message, requestId }` with a generic message; never details of what went wrong. */
export function apiError(status: number, code: string, message: string, requestId = crypto.randomUUID()): Response {
  return Response.json({ code, message, requestId }, { status });
}

/**
 * Rebuilds the headers of every /api response. Only Set-Cookie, Location and our own X-RMD-Raw survive from the input,
 * and no CORS header is ever added: the API is same-origin only.
 */
export function withApiHeaders(res: Response): Response {
  const h = new Headers();
  h.set('Content-Type', 'application/json');
  h.set('Content-Disposition', 'attachment');
  h.set('Content-Security-Policy', "default-src 'none'; sandbox");
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Cache-Control', 'no-store');
  h.set('Referrer-Policy', 'no-referrer');
  // Ours, set by the proxy on a stream op's passed-through body; the app then runs `decode` itself.
  if (res.headers.get('x-rmd-raw') === '1') h.set('X-RMD-Raw', '1');
  for (const c of res.headers.getSetCookie()) h.append('Set-Cookie', c);
  const loc = res.headers.get('location');
  if (loc) h.set('Location', loc);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}
