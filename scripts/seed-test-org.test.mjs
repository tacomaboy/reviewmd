import { Buffer } from 'node:buffer';
import { describe, expect, test } from 'vitest';
import { fixtureRepos, guideContent, parseArgs, specContent, toBase64 } from './seed-test-org.mjs';

describe('parseArgs', () => {
  test('reads org, owner user and machine', () => {
    expect(parseArgs(['--org', 'reviewmd-test-x', '--owner-user', 'jane', '--machine', 'jane-bot'])).toEqual({
      org: 'reviewmd-test-x', ownerUser: 'jane', machine: 'jane-bot',
    });
  });
  test('owner user and machine are optional', () => {
    expect(parseArgs(['--org', 'o'])).toEqual({ org: 'o', ownerUser: null, machine: null });
  });
  test('rejects a missing org, a missing value, unknown flags and bad names', () => {
    expect(() => parseArgs([])).toThrow(/--org is required/);
    expect(() => parseArgs(['--org'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--org', '--machine', 'x'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--org', 'o', '--token', 'abc'])).toThrow(/Unknown argument/);
    expect(() => parseArgs(['--org', 'a/b'])).toThrow(/not a valid GitHub name/);
  });
});

describe('fixture content', () => {
  test('guide.md uses CRLF on every line and no bare LF', () => {
    for (const changed of [false, true]) {
      const text = guideContent(changed);
      const bytes = Buffer.from(text, 'utf8');
      const lf = [...bytes].filter((b) => b === 0x0a).length;
      const crlf = text.split('\r\n').length - 1;
      expect(lf).toBe(crlf);
      expect(crlf).toBeGreaterThan(5);
      expect(text.endsWith('\r\n')).toBe(true);
      expect(text.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    }
  });
  test('spec.md is LF only, has one-line paragraphs and a fenced code block', () => {
    for (const changed of [false, true]) {
      const text = specContent(changed);
      expect(text).not.toContain('\r');
      expect(text).toMatch(/^```js\nconst answer = 42;\n```$/m);
      expect(text.split('\n')[2]).toMatch(/^The first paragraph .{40,}$/);
    }
  });
  test('the changed versions differ from the base on some lines but not all', () => {
    for (const [a, b] of [[guideContent(false), guideContent(true)], [specContent(false), specContent(true)]]) {
      const sep = a.includes('\r\n') ? '\r\n' : '\n';
      const x = a.split(sep);
      const y = b.split(sep);
      expect(y.length).toBe(x.length);
      const diff = x.filter((line, i) => line !== y[i]).length;
      expect(diff).toBeGreaterThan(0);
      expect(diff).toBeLessThan(x.length);
    }
  });
  test('base64 keeps the CR bytes', () => {
    expect(Buffer.from(toBase64('a\r\nb'), 'base64')).toEqual(Buffer.from([0x61, 0x0d, 0x0a, 0x62]));
  });
});

describe('fixtureRepos', () => {
  test('one personal private repo, two private org repos, one public org repo with a fork row', () => {
    const repos = fixtureRepos('the-org', 'jane');
    expect(repos.map((r) => `${r.owner}/${r.name}:${r.visibility}`)).toEqual([
      'jane/rmd-own:private', 'the-org/rmd-org:private', 'the-org/rmd-collab:private', 'the-org/rmd-public:public',
    ]);
    expect(repos.find((r) => r.personal)?.name).toBe('rmd-own');
    expect(repos.find((r) => r.collaborator)?.name).toBe('rmd-collab');
    expect(repos.find((r) => r.fork)?.name).toBe('rmd-public');
  });
});
