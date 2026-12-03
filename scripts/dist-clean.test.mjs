import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

// The mock GitHub is test-only. If any of these strings reaches a build, something imported it.
const FORBIDDEN = ['mock-github', 'localhost:5199', 'octo-e2e'];
const DIST = fileURLToPath(new URL('../dist', import.meta.url));

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else yield p;
  }
}

describe('dist/ holds no mock GitHub', () => {
  const built = existsSync(DIST);
  if (!built) console.warn('dist-clean: dist/ is absent, run "npm run build" first; skipping.');
  test.skipIf(!built)('no file in dist/ mentions the mock, its port or its test user', () => {
    const hits = [];
    for (const f of files(DIST)) {
      const text = readFileSync(f, 'utf8');
      for (const bad of FORBIDDEN) if (text.includes(bad)) hits.push(`${f}: ${bad}`);
    }
    expect(hits).toEqual([]);
  });
});
