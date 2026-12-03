import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { DEFAULT_ORIGINS, resolveOrigins } from './default-origins.mjs';
import { resolveOrigins as viaWriteHeaders } from './write-headers.mjs';
import { checkDeployEnv } from './deploy.mjs';

describe('default origins (R60, I2)', () => {
  test('one source of defaults', () => {
    expect(DEFAULT_ORIGINS).toEqual({ APP_ORIGIN: 'http://localhost:5173', VAULT_ORIGIN: 'http://localhost:5174' });
    expect(viaWriteHeaders).toBe(resolveOrigins);
  });
  test('the vault config resolves the app origin with and without the variable', () => {
    expect(resolveOrigins({}).APP_ORIGIN).toBe('http://localhost:5173');
    expect(resolveOrigins({ REVIEWMD_APP_ORIGIN: '' }).APP_ORIGIN).toBe('http://localhost:5173');
    expect(resolveOrigins({ REVIEWMD_APP_ORIGIN: 'https://app.example' }).APP_ORIGIN).toBe('https://app.example');
  });
  test('vault/vite.config.ts takes its origin from the shared module, not an empty default', () => {
    const src = readFileSync(new URL('../vault/vite.config.ts', import.meta.url), 'utf8');
    expect(src).toContain("scripts/default-origins.mjs");
    expect(src).toContain('resolveOrigins');
    expect(src).not.toMatch(/\?\? ''/);
  });
});

describe('checkDeployEnv (I2)', () => {
  const good = { REVIEWMD_APP_ORIGIN: 'https://app.example.com', REVIEWMD_VAULT_ORIGIN: 'https://vault.example.com' };
  test('accepts real https origins', () => expect(checkDeployEnv(good)).toEqual([]));
  test.each([
    ['unset app', { ...good, REVIEWMD_APP_ORIGIN: undefined }],
    ['unset vault', { ...good, REVIEWMD_VAULT_ORIGIN: undefined }],
    ['empty app', { ...good, REVIEWMD_APP_ORIGIN: '' }],
    ['http app', { ...good, REVIEWMD_APP_ORIGIN: 'http://app.example.com' }],
    ['http vault', { ...good, REVIEWMD_VAULT_ORIGIN: 'http://vault.example.com' }],
    ['localhost app', { ...good, REVIEWMD_APP_ORIGIN: 'https://localhost:5173' }],
    ['localhost vault', { ...good, REVIEWMD_VAULT_ORIGIN: 'https://localhost' }],
    ['subdomain of localhost', { ...good, REVIEWMD_VAULT_ORIGIN: 'https://a.localhost' }],
    ['127.0.0.1', { ...good, REVIEWMD_APP_ORIGIN: 'https://127.0.0.1' }],
    ['ipv6 loopback', { ...good, REVIEWMD_APP_ORIGIN: 'https://[::1]' }],
    ['not a url', { ...good, REVIEWMD_APP_ORIGIN: 'app.example.com' }],
  ])('refuses %s with a plain message', (_n, env) => {
    const problems = checkDeployEnv(env);
    expect(problems.length).toBeGreaterThan(0);
    for (const p of problems) expect(p).not.toMatch(/PAT|OAuth|hunk/);
  });
});
