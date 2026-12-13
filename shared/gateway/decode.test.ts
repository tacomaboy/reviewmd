import { expect, test } from 'vitest';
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
