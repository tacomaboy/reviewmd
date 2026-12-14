import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const deployPath = fileURLToPath(new URL('./deploy.mjs', import.meta.url));

function createStubEnv() {
  const stubDir = mkdtempSync(join(tmpdir(), 'rmd-deploy-'));
  const npxPath = join(stubDir, process.platform === 'win32' ? 'npx.cmd' : 'npx');
  const content = process.platform === 'win32'
    ? '@echo off\r\necho stub > "%STUB_MARKER%"\r\nexit /b 99\r\n'
    : '#!/bin/sh\necho stub > "$STUB_MARKER"\nexit 99\n';
  writeFileSync(npxPath, content, 'utf8');
  if (process.platform !== 'win32') chmodSync(npxPath, 0o755);

  const env = { ...process.env };
  delete env.REVIEWMD_APP_ORIGIN;
  delete env.REVIEWMD_VAULT_ORIGIN;
  env.PATH = stubDir + (process.platform === 'win32' ? ';' : ':') + (env.PATH ?? env.Path ?? '');
  env.Path = env.PATH;
  env.STUB_MARKER = join(stubDir, 'marker.txt');

  return { stubDir, env };
}

describe('deploy.mjs --check-only', () => {
  test('exits 1 and prints REVIEWMD_APP_ORIGIN when both origins are missing', () => {
    const { env } = createStubEnv();
    const result = spawnSync(process.execPath, [deployPath, '--check-only'], { env, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('REVIEWMD_APP_ORIGIN');
  });

  test('exits 0 when both origins are set and does not run wrangler', () => {
    const { env, stubDir } = createStubEnv();
    env.REVIEWMD_APP_ORIGIN = 'https://reviewmd-app.example.workers.dev';
    env.REVIEWMD_VAULT_ORIGIN = 'https://reviewmd-vault.example.workers.dev';
    const result = spawnSync(process.execPath, [deployPath, '--check-only'], { env, encoding: 'utf8' });
    const markerPath = join(stubDir, 'marker.txt');
    expect(result.status).toBe(0);
    expect(existsSync(markerPath)).toBe(false);
  });
});

describe('vault asset settings', () => {
  test('the vault serves keys.html and gateway.html at their own paths and 404s everything else', async () => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync(fileURLToPath(new URL('../vault/wrangler.jsonc', import.meta.url)), 'utf8');
    const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));
    // Cloudflare's default html_handling redirects /keys.html to /keys (307); check-deploy requires a 200.
    expect(config.assets.html_handling).toBe('none');
    expect(config.assets.not_found_handling).toBe('none');
  });
});

// F-57: the e2e environment raises only the sign-in limit; the deployed limits stay as they are, and every limiter the
// app uses is restated (a non-inheritable key) with the same namespace.
describe('app rate limits', () => {
  test('the e2e environment allows more sign-ins a minute than the deployed app, and changes nothing else', async () => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync(fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)), 'utf8');
    const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));
    const byName = (list) => Object.fromEntries(list.map((l) => [l.name, l]));
    const deployed = byName(config.ratelimits);
    const e2e = byName(config.env.e2e.ratelimits);
    expect(deployed.AUTH_LIMITER.simple).toEqual({ limit: 20, period: 60 });
    expect(e2e.AUTH_LIMITER.simple.limit).toBeGreaterThanOrEqual(500);
    expect(Object.keys(e2e).sort()).toEqual(Object.keys(deployed).sort());
    for (const name of Object.keys(deployed)) {
      expect(e2e[name].namespace_id, name).toBe(deployed[name].namespace_id);
      if (name !== 'AUTH_LIMITER') expect(e2e[name].simple, name).toEqual(deployed[name].simple);
    }
  });
});
