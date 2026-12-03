import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { MOCK_APP } from '../test/mock-github/app.ts';
import { renderE2eVars, writeE2eVars } from './write-e2e-vars.mjs';

const dirs = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'rmd-e2e-')); dirs.push(d); return d; };
const parse = (text) => Object.fromEntries(text.trim().split('\n').filter((l) => !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

describe('write-e2e-vars', () => {
  test('writes the fake GitHub App values the mock accepts, and nothing else', () => {
    const v = parse(renderE2eVars());
    expect(v.GITHUB_APP_CLIENT_ID).toBe(MOCK_APP.clientId);
    expect(v.GITHUB_APP_CLIENT_SECRET).toBe(MOCK_APP.clientSecret);
    expect(v.GITHUB_APP_SLUG).toBe(MOCK_APP.slug);
    expect(Object.keys(v).sort()).toEqual(['GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET', 'GITHUB_APP_SLUG', 'SESSION_KEY']);
  });

  test('SESSION_KEY is 32 random bytes (base64url) and different every run', () => {
    const a = parse(renderE2eVars()).SESSION_KEY;
    const b = parse(renderE2eVars()).SESSION_KEY;
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(globalThis.atob(a.replace(/-/g, '+').replace(/_/g, '/'))).toHaveLength(32);
    expect(a).not.toBe(b);
  });

  test('writeE2eVars creates the file and replaces it with a fresh key next time', () => {
    const file = join(tmp(), '.dev.vars.e2e');
    writeE2eVars(file);
    const first = parse(readFileSync(file, 'utf8')).SESSION_KEY;
    writeE2eVars(file);
    expect(parse(readFileSync(file, 'utf8')).SESSION_KEY).not.toBe(first);
  });

  test('the generated file name is git-ignored, so nothing secret is ever committed', () => {
    const ignore = readFileSync('.gitignore', 'utf8').split('\n');
    expect(ignore).toContain('.dev.vars.*');
  });
});
