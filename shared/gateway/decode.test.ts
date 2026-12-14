import { describe, expect, test } from 'vitest';
import { decodeResponse } from './decode';
import { gwError } from './errors';

function decodeCompare(body: unknown, status = 200) {
  return decodeResponse('compareHeads', { status, headers: new Headers(), body });
}

test.each(['identical', 'behind', 'diverged'])('compareHeads decodes %s with no changed files', (status) => {
  expect(decodeCompare({ status, total_commits: 0, commits: [] })).toEqual({
    ok: true, data: { status, totalCommits: 0, commits: [], files: [], filesTruncated: false },
  });
});

test('compareHeads keeps the newest 50 commits in order and returns only the capped fields', () => {
  const headline = 'x'.repeat(199) + '📄';
  const commits = Array.from({ length: 52 }, (_, i) => ({
    sha: `sha-${i}`, author: i === 3 || i === 4 ? null : { login: 'login' }, url: 'unused',
    commit: { message: `${headline}more\r\nCommit body`, author: i === 4 ? null : { name: 'Commit author' } },
  }));
  const files = Array.from({ length: 301 }, (_, i) => ({ filename: `docs/${i}.md`, status: 'modified', patch: 'unused' }));
  expect(decodeCompare({ status: 'diverged', total_commits: 52, commits, files, url: 'unused' })).toEqual({
    ok: true,
    data: {
      status: 'diverged', totalCommits: 52, filesTruncated: true,
      commits: commits.slice(2).map((c) => ({ oid: c.sha, author: c.author?.login ?? c.commit.author?.name ?? null, headline })),
      files: files.slice(0, 300).map((f) => ({ path: f.filename, status: f.status })),
    },
  });
});

test('compareHeads flags a file list that reaches GitHub’s 300-file limit', () => {
  const files = Array.from({ length: 300 }, (_, i) => ({ filename: `docs/${i}.md`, status: 'added' }));
  expect(decodeCompare({ status: 'ahead', total_commits: 0, commits: [], files })).toMatchObject({
    ok: true, data: { filesTruncated: true },
  });
});

test('compareHeads returns generic errors for a bad response or an upstream failure', () => {
  expect(decodeCompare({ status: 'unknown', total_commits: 0, commits: [], files: [] })).toEqual({ ok: false, error: gwError('upstream') });
  expect(decodeCompare({ message: 'private details' }, 404)).toEqual({ ok: false, error: gwError('not_found') });
});

// R293: a thread is read as its first comment and its latest 100, so a new reply is never the one left out; GitHub's
// total says how many replies between them the read skipped.
describe('listThreads reads the first comment and the latest 100 of each thread (R293)', () => {
  const c = (i: number) => ({
    id: `PRRC_${i}`, author: { login: 'a', avatarUrl: '' }, authorAssociation: 'MEMBER', body: `b${i}`, bodyHTML: `<p>b${i}</p>`,
    createdAt: 't', updatedAt: 't', state: 'SUBMITTED', editor: null, fullDatabaseId: String(4_900_000_000 + i),
  });
  const threadOf = (total: number) => ({
    id: 'PRRT_1', path: 'a.md', subjectType: 'LINE', line: 1, startLine: null, originalLine: 1, diffSide: 'RIGHT', startDiffSide: null,
    isResolved: false, isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: true, viewerCanReply: true,
    firstComment: { nodes: total > 0 ? [c(0)] : [] },
    comments: { totalCount: total, nodes: Array.from({ length: Math.min(total, 100) }, (_, i) => c(total - Math.min(total, 100) + i)) },
  });
  const read = (total: number) => {
    const body = { data: { repository: { pullRequest: { headRefOid: 'h', reviewThreads: { pageInfo: { endCursor: null, hasNextPage: false }, nodes: [threadOf(total)] } } } } };
    const r = decodeResponse('listThreads', { status: 200, headers: new Headers(), body });
    if (!r.ok) throw new Error(r.error.code);
    return r.data.threads[0]!;
  };

  test('up to 101 comments, every one is read and none is skipped', () => {
    for (const total of [0, 1, 2, 100, 101]) {
      const t = read(total);
      expect(t.comments.map((x) => x.id), String(total)).toEqual(Array.from({ length: total }, (_, i) => `PRRC_${i}`));
      expect(t, String(total)).not.toHaveProperty('skippedReplies');
    }
  });

  test('past 101, the first comment, then the latest 100, and the count of replies between', () => {
    const t = read(250);
    expect(t.comments).toHaveLength(101);
    expect(t.comments[0]!.id).toBe('PRRC_0');
    expect(t.comments[1]!.id).toBe('PRRC_150');
    expect(t.comments.at(-1)!.id).toBe('PRRC_249');
    expect(t.skippedReplies).toBe(149);
    // the first comment's GitHub number, for a link to the thread itself (#discussion_r…)
    expect(t.comments[0]!.fullDatabaseId).toBe('4900000000');
  });

  test("a comment's GitHub number is kept only as GitHub's digits", () => {
    const withId = (id: unknown) => {
      const t = threadOf(1);
      (t.comments.nodes[0] as Record<string, unknown>)['fullDatabaseId'] = id;
      t.firstComment.nodes = [];
      const body = { data: { repository: { pullRequest: { headRefOid: 'h', reviewThreads: { pageInfo: { endCursor: null, hasNextPage: false }, nodes: [t] } } } } };
      const r = decodeResponse('listThreads', { status: 200, headers: new Headers(), body });
      if (!r.ok) throw new Error(r.error.code);
      return r.data.threads[0]!.comments[0]!;
    };
    expect(withId('4906477733').fullDatabaseId).toBe('4906477733');
    expect(withId('1').fullDatabaseId).toBe('1');
    for (const bad of [4906477733, '0', '-1', '12a', ' 12', '1'.repeat(21), '', null, undefined, '../x', '1#x']) {
      expect(withId(bad), String(bad)).not.toHaveProperty('fullDatabaseId');
    }
  });

  test('a thread without its total is refused, not read as complete', () => {
    const t = threadOf(3) as Record<string, unknown>;
    t['comments'] = { nodes: [c(0), c(1), c(2)] };
    const body = { data: { repository: { pullRequest: { headRefOid: 'h', reviewThreads: { pageInfo: { endCursor: null, hasNextPage: false }, nodes: [t] } } } } };
    expect(decodeResponse('listThreads', { status: 200, headers: new Headers(), body }).ok).toBe(false);
  });
});
