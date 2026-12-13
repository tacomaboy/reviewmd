import { apiError } from './headers';

// The one exception to checkApiRequest: browsers send reports without the custom header or JSON media type.
// It reads no report data, changes no application state and returns no data. The usual request log counts it.
// Expected reports (R230): a document or comment holding `<base href>` raises `base-uri` enforce reports when it is
// opened. Chromium gives documents made by DOMParser the page's policy, so the sanitizer's inert parse (and DOMPurify's
// own) is refused the base address. That is the policy working, not an injection; no other report is expected.
export function handleCspReport(req: Request, requestId: string): Response {
  void req.body?.cancel().catch(() => {});
  if (req.method !== 'POST') return apiError(405, 'method_not_allowed', 'That method is not allowed.', requestId);
  const type = (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/csp-report' && type !== 'application/reports+json') {
    return apiError(415, 'unsupported_media_type', 'This request was not allowed.', requestId);
  }
  return new Response(null, { status: 204 });
}
