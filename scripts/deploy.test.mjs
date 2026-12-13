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
