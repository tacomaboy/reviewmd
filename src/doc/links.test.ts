import { describe, expect, test } from 'vitest';
import { classifyHref, githubBlobUrl, headingSlugs, resolveRepoPath } from './links';

describe('resolveRepoPath', () => {
  test.each([
    ['docs/guide.md', 'other.md', 'docs/other.md'],
    ['docs/guide.md', './other.md', 'docs/other.md'],
    ['docs/guide.md', '../README.md', 'README.md'],
    ['docs/guide.md', 'sub/../x.md', 'docs/x.md'],
    ['docs/guide.md', '/top.md', 'top.md'],
    ['docs/a/b/c.md', '../../x.md', 'docs/x.md'],
  ])('%s + %s → %s', (from, rel, want) => expect(resolveRepoPath(from, rel)).toBe(want));

  test('climbing above the repo root is clamped to the root', () => {
    expect(resolveRepoPath('docs/guide.md', '../../../../etc/passwd')).toBe('etc/passwd');
    expect(resolveRepoPath('guide.md', '../x.md')).toBe('x.md');
  });

  test('encoded dots and separators cannot get around the clamp', () => {
    expect(resolveRepoPath('docs/guide.md', '%2e%2e/%2e%2e/x.md')).toBe('x.md');
    expect(resolveRepoPath('docs/guide.md', '..%2fx.md')).toBe('x.md');
  });

  test('bad escapes and control characters are refused', () => {
    expect(resolveRepoPath('a.md', '%E0%A4%A')).toBeNull();
    expect(resolveRepoPath('a.md', 'x%00y.md')).toBeNull();
    expect(resolveRepoPath('a.md', '')).toBeNull();
  });
});

describe('githubBlobUrl', () => {
  const ctx = { owner: 'acme', repo: 'docs', headOid: 'a'.repeat(40), path: 'docs/guide.md' };
  test('points at the file at the head commit, each segment encoded', () => {
    expect(githubBlobUrl(ctx, 'other file.md')).toBe(`https://github.com/acme/docs/blob/${'a'.repeat(40)}/docs/other%20file.md`);
  });
  test('keeps a fragment', () => {
    expect(githubBlobUrl(ctx, '../x.md#Some Heading')).toBe(`https://github.com/acme/docs/blob/${'a'.repeat(40)}/x.md#Some%20Heading`);
  });
  test('drops a query string', () => {
    expect(githubBlobUrl(ctx, 'x.md?plain=1')).toBe(`https://github.com/acme/docs/blob/${'a'.repeat(40)}/docs/x.md`);
  });
  test('is null when the path cannot be resolved', () => {
    expect(githubBlobUrl(ctx, '%00')).toBeNull();
  });
});

describe('classifyHref', () => {
  test('external, fragment, relative, refused', () => {
    expect(classifyHref('https://example.com')).toBe('external');
    expect(classifyHref('mailto:a@example.com')).toBe('external');
    expect(classifyHref('#x')).toBe('fragment');
    expect(classifyHref('a/b.md')).toBe('relative');
    expect(classifyHref('javascript:alert(1)')).toBe('refused');
    expect(classifyHref('//evil.example')).toBe('refused');
  });
});

describe('headingSlugs', () => {
  test('repeats are numbered exactly as GitHub (github-slugger) does: a later heading never reuses an earlier suffixed slug', () => {
    expect(headingSlugs(['a', 'a', 'a-1'])).toEqual(['a', 'a-1', 'a-1-1']);
    expect(headingSlugs(['a-1', 'a', 'a'])).toEqual(['a-1', 'a', 'a-2']);
    expect(headingSlugs(['a', 'a-1', 'a', 'a', 'a-2'])).toEqual(['a', 'a-1', 'a-2', 'a-3', 'a-2-1']);
    const many = headingSlugs([...Array.from({ length: 50 }, (_, i) => 'x-' + (i + 1)), ...Array(60).fill('x')]);
    expect(new Set(many).size).toBe(many.length);
  });
  test('build-marks #1: github-slugger\'s characters: letters (Alphabetic), marks, decimal digits, connector punctuation and joiners are kept; nothing else', () => {
    expect(headingSlugs(['m² area', 'CO₂ levels', '½ cup', '① step'])).toEqual(['m-area', 'co-levels', '-cup', '-step']);
    expect(headingSlugs(['a‿b', 'a＿b', 'snake_case'])).toEqual(['a‿b', 'a＿b', 'snake_case']);
    expect(headingSlugs(['می‌خواهم', 'क्‍ष', 'a‍b'])).toEqual(['می‌خواهم', 'क्‍ष', 'a‍b']);
    expect(headingSlugs(['👨‍👩‍👧 family'])).toEqual(['‍‍-family']);
    expect(headingSlugs(['ⓐ circled', 'Ⓐ'])).toEqual(['ⓐ-circled', 'ⓐ']);
  });

  test('GitHub-style: lower case, punctuation dropped, spaces to hyphens, repeats numbered', () => {
    expect(headingSlugs(['Hello, World!', 'Hello, World!', 'A  B', '日本語', 'What is `code`?'])).toEqual(['hello-world', 'hello-world-1', 'a--b', '日本語', 'what-is-code']);
  });
});
