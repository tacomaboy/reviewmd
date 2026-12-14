import { describe, expect, test } from 'vitest';
import { hashForPr, parsePrInput, routeFromHash } from './routes';

const PR = { owner: 'a', repo: 'b', number: 12 };

describe('parsePrInput', () => {
  test.each(['https://github.com/a/b/pull/12/files', 'github.com/a/b/pull/12', 'a/b#12', 'https://www.github.com/a/b/pull/12?x=1#y', '  https://github.com/a/b/pull/12  ', 'https://GitHub.com/a/b/pull/12/'])(
    'parses %s',
    (s) => expect(parsePrInput(s)).toEqual(PR),
  );

  test.each([
    'https://github.com/a/b/issues/12',
    'https://github.com/a/b/pull/0',
    'https://github.com/a/b/pull/-3',
    'https://github.com/a/b/pull/abc',
    'https://github.com/a/b/pull/99999999999999999999',
    'https://github.com/-bad/b/pull/1',
    'https://github.com/a--b/b/pull/1',
    'https://github.com/a/b/c/pull/1',
    'https://github.com.evil.example/a/b/pull/12',
    'https://gist.github.com/a/b/pull/12',
    'https://evil.example/github.com/a/b/pull/12',
    'http://github.com/a/b/pull/12',
    'ftp://github.com/a/b/pull/12',
    'xhttps://github.com/a/b/pull/12',
    'https://user@github.com/a/b/pull/12',
    'https://github.com:8080/a/b/pull/12',
    'a/b#0', 'a/b#', 'a/b', '#12', 'a/b/c#1', 'a b/c#1', '', '   ',
  ])('rejects %j', (s) => expect(parsePrInput(s)).toBeNull());
});

describe('routes', () => {
  test('round trip, with and without a file', () => {
    expect(hashForPr(PR)).toBe('#/a/b/pull/12');
    expect(routeFromHash('#/a/b/pull/12')).toEqual({ kind: 'pr', pr: PR });
    const h = hashForPr(PR, 'docs/read me.md');
    expect(h).toBe('#/a/b/pull/12?file=docs%2Fread%20me.md');
    expect(routeFromHash(h)).toEqual({ kind: 'pr', pr: PR, file: 'docs/read me.md' });
  });

  test('hashForPr leaves out a file that is not a safe path', () => {
    expect(hashForPr(PR, '../x')).toBe('#/a/b/pull/12');
    expect(hashForPr(PR, '/abs')).toBe('#/a/b/pull/12');
    expect(hashForPr(PR, 'a\\b')).toBe('#/a/b/pull/12');
  });

  test.each(['', '#', '#/', 'nonsense', '#/a/b/pull/0', '#/a/b/pull/1x', '#/a/b/issues/1', '#/-a/b/pull/1', '#/a/../pull/1', '#/a/b/pull/1/extra', '#/a/b/pull/12?file=../x', '#/a/b/pull/12?file=%2Fabs', '#/a/b/pull/12?file=a%5Cb'])(
    '%j goes home (or drops an unsafe file)',
    (h) => {
      const r = routeFromHash(h);
      if (r.kind === 'pr') expect(r.file).toBeUndefined();
      else expect(r).toEqual({ kind: 'home' });
    },
  );

  test('an unsafe file path is dropped but the PR is kept', () => {
    expect(routeFromHash('#/a/b/pull/12?file=..%2Fx')).toEqual({ kind: 'pr', pr: PR });
  });

  test('a path with a bad escape does not throw', () => {
    expect(routeFromHash('#/a/b/pull/12?file=%E0%A4%A')).toEqual({ kind: 'pr', pr: PR });
  });
});
