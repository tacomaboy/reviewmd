// Checks a key the user typed, through the same gateway executor and catalog the vault frame uses.
// No ad-hoc fetch and no query text: only catalog operations, with the candidate as the one credential.
import { createExecutor } from '../../shared/gateway/execute';
import { WriteLimiter } from '../../shared/gateway/limiter';
import type { GatewayError, OpResult, PrRef } from '../../shared/gateway/types';
import type { TokenKind } from './store';

export type ValidateResult =
  | { ok: true; login: string; kind: TokenKind }
  | { ok: false; reason: 'not_a_token' | 'classic_not_allowed' | 'rejected' | 'org_approval_pending' | 'no_access_to_pr' | 'unreachable' };

export type ValidateOptions = { allowClassic?: boolean };

const GITHUB_API = 'https://api.github.com';
/** The frame refuses anything longer, so a longer one is not worth checking. */
const MAX_TOKEN_CHARS = 1024;
const CHARSET = /^[A-Za-z0-9_]+$/;
const APPROVAL = /approv/i;
/* getViewer ignores the PR; the catalog still wants a well-formed reference. */
const NO_PR: PrRef = { owner: 'reviewmd-key-check', repo: 'none', number: 1 };

function kindOf(token: string): TokenKind | null {
  if (token.length > MAX_TOKEN_CHARS) return null;
  for (const [prefix, kind] of [['github_pat_', 'fine-grained'], ['ghp_', 'classic']] as const) {
    if (token.startsWith(prefix) && token.length > prefix.length && CHARSET.test(token.slice(prefix.length))) return kind;
  }
  return null;
}

/** Collects every message in a GitHub error body (REST `message`, GraphQL `errors[].message`). */
function messagesOf(body: unknown): string[] {
  if (typeof body !== 'object' || body === null) return [];
  const b = body as { message?: unknown; errors?: unknown };
  const out: string[] = typeof b.message === 'string' ? [b.message] : [];
  if (Array.isArray(b.errors)) for (const e of b.errors) if (typeof e === 'object' && e !== null && typeof (e as { message?: unknown }).message === 'string') out.push((e as { message: string }).message);
  return out;
}

export async function validateToken(token: string, pr: PrRef | null, fetchFn: typeof fetch, opts: ValidateOptions = {}): Promise<ValidateResult> {
  const candidate = token.trim();
  const kind = kindOf(candidate);
  if (!kind) return { ok: false, reason: 'not_a_token' };
  if (kind === 'classic' && opts.allowClassic !== true) return { ok: false, reason: 'classic_not_allowed' };

  // The executor flattens GitHub's wording on purpose. Approval is only visible in the raw message, so watch for it here.
  let approvalSeen = false;
  const watching = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.delete('user-agent'); // browsers do not let a page set it
    const res = await fetchFn(input, { ...init, headers });
    try {
      if (!res.ok || (res.headers.get('content-type') ?? '').includes('json')) {
        const body: unknown = await res.clone().json();
        if (messagesOf(body).some((m) => APPROVAL.test(m))) approvalSeen = true;
      }
    } catch {
      // unreadable body: no signal
    }
    return res;
  }) as typeof fetch;

  const executor = createExecutor({
    fetch: watching,
    getToken: async () => candidate,
    apiOrigin: GITHUB_API,
    userAgent: '',
    limiter: new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 20 }),
    appMode: false,
  });

  const verdict = (e: GatewayError, onForbidden: 'no_access_to_pr' | 'unreachable' | 'rejected'): ValidateResult => {
    if (e.code === 'unauthorized') return { ok: false, reason: 'rejected' };
    if (approvalSeen && (e.code === 'forbidden' || e.code === 'not_installed' || e.code === 'not_found')) return { ok: false, reason: 'org_approval_pending' };
    if (e.code === 'not_found') return { ok: false, reason: onForbidden };
    if (e.code === 'forbidden' || e.code === 'not_installed') return { ok: false, reason: onForbidden };
    return { ok: false, reason: 'unreachable' };
  };

  const viewer: OpResult<'getViewer'> = await executor.call({ op: 'getViewer', pr: pr ?? NO_PR, vars: {} });
  if (!viewer.ok) {
    // GitHub refusing the key itself (403) is a verdict on the key, not a connection problem; only network and upstream failures are "unreachable".
    if (viewer.error.code === 'forbidden' || viewer.error.code === 'not_installed') return verdict(viewer.error, 'rejected');
    return verdict(viewer.error, 'unreachable');
  }
  if (pr) {
    const res = await executor.call({ op: 'getPullRequest', pr, vars: {} });
    if (!res.ok) return verdict(res.error, 'no_access_to_pr');
  }
  return { ok: true, login: viewer.data.login, kind };
}

/**
 * GitHub's pre-filled "new fine-grained key" page. Comment-only needs to read files, not change them.
 * `repo` is accepted to match the planned signature and is deliberately unused: the page targets the owner, not one repository.
 */
export function tokenTemplateUrl(o: { owner: string; repo?: string; commentOnly: boolean }): string {
  const q = new URLSearchParams({
    name: 'Review-MD',
    target_name: o.owner,
    expires_in: '30',
    contents: o.commentOnly ? 'read' : 'write',
    pull_requests: 'write',
  });
  return `https://github.com/settings/personal-access-tokens/new?${q.toString()}`;
}
