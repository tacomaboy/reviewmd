import { describe, expect, test } from 'vitest';
import * as Q from '../../shared/gateway/queries';
import { tokenTemplateUrl, validateToken } from './validate-token';

const FG = 'github_pat_11ABCDEF0abcdef_ghijklmnop';
const CLASSIC = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const PR = { owner: 'acme', repo: 'docs', number: 7 };
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

const NAMES = new Map<string, string>(Object.entries(Q).filter(([k, v]) => k.startsWith('RMD_') && typeof v === 'string').map(([k, v]) => [v as string, k]));
const json = (data: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' }, ...init });
const viewerOk = () => json({ data: { viewer: { login: 'octo', databaseId: 5, avatarUrl: 'u' } } });
const prOk = () =>
  json({
    data: {
      repository: {
        isArchived: false,
        pullRequest: {
          id: 'PR_1', title: 'T', state: 'OPEN', isDraft: false, locked: false, isCrossRepository: false, viewerDidAuthor: false,
          headRefName: 'feat', headRefOid: HEAD, baseRefOid: BASE, headRef: { id: 'R' }, headRepository: { name: 'docs', owner: { login: 'acme' } },
          author: { login: 'alice' }, reviews: { nodes: [] }, reviewRequests: { nodes: [] }, comments: { nodes: [] }, assignees: { nodes: [] },
        },
      },
    },
  });

type Seen = { name: string; auth: string | null; url: string };
function stub(routes: Record<string, () => Response>) {
  const seen: Seen[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { query?: string }) : {};
    const name = (body.query && NAMES.get(body.query)) || 'UNKNOWN';
    seen.push({ name, auth: new Headers(init?.headers).get('authorization'), url: String(input) });
    const h = routes[name];
    return h ? h() : json({ message: 'no route' }, { status: 599 });
  }) as unknown as typeof fetch;
  return { f, seen };
}

describe('validateToken', () => {
  test('a fine-grained key resolves to its login through getViewer, with the candidate as the only credential', async () => {
    const { f, seen } = stub({ RMD_getViewer: viewerOk });
    expect(await validateToken(`  ${FG}\n`, null, f)).toEqual({ ok: true, login: 'octo', kind: 'fine-grained' });
    expect(seen).toEqual([{ name: 'RMD_getViewer', auth: `Bearer ${FG}`, url: 'https://api.github.com/graphql' }]);
  });

  test('anything without a known prefix, or with odd characters, is not a token and never reaches the network', async () => {
    const { f, seen } = stub({});
    for (const t of ['', 'hello', 'gho_abc', 'github_pat_', 'ghp_', 'ghp_ab cd', 'github_pat_ab\ncd', `ghp_${'a'.repeat(2000)}`]) {
      expect(await validateToken(t, null, f)).toEqual({ ok: false, reason: 'not_a_token' });
    }
    expect(seen).toEqual([]);
  });

  test('classic token refused unless advanced enabled', async () => {
    const { f, seen } = stub({ RMD_getViewer: viewerOk });
    expect(await validateToken(CLASSIC, null, f)).toEqual({ ok: false, reason: 'classic_not_allowed' });
    expect(seen).toEqual([]);
    expect(await validateToken(CLASSIC, null, f, { allowClassic: true })).toEqual({ ok: true, login: 'octo', kind: 'classic' });
  });

  test('401 means rejected', async () => {
    const { f } = stub({ RMD_getViewer: () => json({ message: 'Bad credentials' }, { status: 401 }) });
    expect(await validateToken(FG, null, f)).toEqual({ ok: false, reason: 'rejected' });
  });

  test('org approval pending heuristic: 403 with message mentioning approval → org_approval_pending', async () => {
    const { f } = stub({
      RMD_getViewer: viewerOk,
      RMD_getPullRequest: () => json({ message: 'The organization has enabled approval for fine-grained tokens; it is pending approval.' }, { status: 403 }),
    });
    expect(await validateToken(FG, PR, f)).toEqual({ ok: false, reason: 'org_approval_pending' });
  });

  test('a 403 without approval wording is no access to the PR', async () => {
    const { f } = stub({ RMD_getViewer: viewerOk, RMD_getPullRequest: () => json({ message: 'Resource not accessible by personal access token' }, { status: 403 }) });
    expect(await validateToken(FG, PR, f)).toEqual({ ok: false, reason: 'no_access_to_pr' });
  });

  test('a GraphQL FORBIDDEN naming approval also counts as pending', async () => {
    const { f } = stub({
      RMD_getViewer: viewerOk,
      RMD_getPullRequest: () => json({ data: null, errors: [{ type: 'FORBIDDEN', message: 'Token request is awaiting approval by the organization owners.' }] }),
    });
    expect(await validateToken(FG, PR, f)).toEqual({ ok: false, reason: 'org_approval_pending' });
  });

  test('404 / not_found for the PR means no_access_to_pr; success with a PR checks that PR', async () => {
    const nf = stub({ RMD_getViewer: viewerOk, RMD_getPullRequest: () => json({ data: { repository: null }, errors: [{ type: 'NOT_FOUND', message: 'x' }] }) });
    expect(await validateToken(FG, PR, nf.f)).toEqual({ ok: false, reason: 'no_access_to_pr' });
    const ok = stub({ RMD_getViewer: viewerOk, RMD_getPullRequest: prOk });
    expect(await validateToken(FG, PR, ok.f)).toEqual({ ok: true, login: 'octo', kind: 'fine-grained' });
    expect(ok.seen.map((s) => s.name)).toEqual(['RMD_getViewer', 'RMD_getPullRequest']);
  });

  test('network failure or an upstream error is "unreachable", not a verdict on the key', async () => {
    const boom = (async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
    expect(await validateToken(FG, null, boom)).toEqual({ ok: false, reason: 'unreachable' });
    const { f } = stub({ RMD_getViewer: () => json({ message: 'oops' }, { status: 502 }) });
    expect(await validateToken(FG, null, f)).toEqual({ ok: false, reason: 'unreachable' });
  });
});

describe('tokenTemplateUrl', () => {
  const parse = (u: string) => new URL(u);

  test('template url carries target_name, expires_in=30, contents and pull_requests permissions', () => {
    const u = parse(tokenTemplateUrl({ owner: 'acme', repo: 'docs', commentOnly: false }));
    expect(`${u.origin}${u.pathname}`).toBe('https://github.com/settings/personal-access-tokens/new');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      name: 'Review-MD', target_name: 'acme', expires_in: '30', contents: 'write', pull_requests: 'write',
    });
  });

  test('comment-only asks for read on contents', () => {
    const p = parse(tokenTemplateUrl({ owner: 'acme', commentOnly: true })).searchParams;
    expect(p.get('contents')).toBe('read');
    expect(p.get('pull_requests')).toBe('write');
  });

  test('owner is URL-encoded, never concatenated', () => {
    const u = tokenTemplateUrl({ owner: 'a&b=c', commentOnly: false });
    expect(parse(u).searchParams.get('target_name')).toBe('a&b=c');
    expect(parse(u).searchParams.getAll('contents')).toEqual(['write']);
  });
});

describe('validateToken: a refusal on the key check is not a connection problem', () => {
  test('a plain 403 on getViewer is "rejected", not "unreachable"', async () => {
    const { f } = stub({ RMD_getViewer: () => json({ message: 'Resource not accessible by personal access token' }, { status: 403 }) });
    expect(await validateToken(FG, null, f)).toEqual({ ok: false, reason: 'rejected' });
  });

  test('a 403 on getViewer that talks about approval is still org_approval_pending', async () => {
    const { f } = stub({ RMD_getViewer: () => json({ message: 'This token is pending approval by the organization.' }, { status: 403 }) });
    expect(await validateToken(FG, null, f)).toEqual({ ok: false, reason: 'org_approval_pending' });
  });

  test('rate limits and upstream failures on getViewer stay "unreachable"', async () => {
    const limited = stub({ RMD_getViewer: () => json({ message: 'API rate limit exceeded' }, { status: 429 }) });
    expect(await validateToken(FG, null, limited.f)).toEqual({ ok: false, reason: 'unreachable' });
    const down = stub({ RMD_getViewer: () => json({ message: 'bad gateway' }, { status: 503 }) });
    expect(await validateToken(FG, null, down.f)).toEqual({ ok: false, reason: 'unreachable' });
  });
});
