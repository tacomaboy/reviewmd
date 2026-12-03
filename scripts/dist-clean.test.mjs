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

// R88: katex is only used by micromark-extension-math's HTML extension, which ReviewMD does not ship.
describe('dist/ holds no katex', () => {
  const built = existsSync(DIST);
  test.skipIf(!built)('no file in dist/ mentions katex', () => {
    const hits = [];
    for (const f of files(DIST)) {
      if (/katex/i.test(readFileSync(f, 'utf8'))) hits.push(f);
    }
    expect(hits).toEqual([]);
  });
});

// Spec 8.6/9.1: no Milkdown components (link tooltips had script-injection bugs), no Crepe, no emoji plugin. These are strings
// their custom elements and packages carry, so a build that pulled any of them in would show them.
const MILKDOWN_COMPONENT_MARKERS = [
  'milkdown-link-preview', 'milkdown-link-edit', 'milkdown-code-language-search', 'milkdown-code-block-placeholder',
  'milkdown-image-block', 'milkdown-image-inline', 'milkdown-image-upload', 'milkdown-table-block', 'milkdown-list-item-block',
  '@milkdown/components', '@milkdown/crepe', '@milkdown/plugin-emoji',
];
describe('dist/ holds no Milkdown components, Crepe or emoji plugin', () => {
  const built = existsSync(DIST);
  test.skipIf(!built)('none of their identifying strings appear in any built file', () => {
    const hits = [];
    for (const f of files(DIST)) {
      const text = readFileSync(f, 'utf8');
      for (const marker of MILKDOWN_COMPONENT_MARKERS) if (text.includes(marker)) hits.push(`${f}: ${marker}`);
    }
    expect(hits).toEqual([]);
  });
});

// The parse guard's Worker is a module Worker the bundler emits under /assets/ (the page's script-src), never a blob: worker.
describe('dist/ ships the parse Worker as an /assets/ module', () => {
  const built = existsSync(join(DIST, 'client', 'assets'));
  test.skipIf(!built)('parse-worker is its own file under assets/ and the app creates it from that URL', () => {
    const assets = join(DIST, 'client', 'assets');
    const names = readdirSync(assets);
    const worker = names.find((n) => /^parse-worker-.*\.js$/.test(n));
    expect(worker).toBeDefined();
    const main = names.filter((n) => /^index-.*\.js$/.test(n)).map((n) => readFileSync(join(assets, n), 'utf8')).join('\n');
    expect(main).toContain(worker);
    expect(main).toMatch(/type:\s*["'`]module["'`]/);
    for (const f of files(join(DIST, 'client'))) {
      if (f.endsWith('.js')) expect(readFileSync(f, 'utf8'), f).not.toMatch(/createObjectURL\([^)]*\)[^;]{0,80}Worker|new Worker\(\s*URL\.createObjectURL/);
    }
  });
});
