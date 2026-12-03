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

/**
 * Sweep S17(a): every `new Worker(` / `new SharedWorker(` whose argument is a blob: or data: address, or that a
 * createObjectURL( call comes before within the same statement group (back to the nearest brace), as Vite's inline-worker
 * template does. createObjectURL elsewhere (images, Task 17) is fine.
 */
export function blobWorkers(js) {
  const hits = [];
  const re = /new\s+(?:Shared)?Worker\s*\(/g;
  let m;
  while ((m = re.exec(js)) !== null) {
    const arg = js.slice(re.lastIndex, re.lastIndex + 200);
    const head = arg.replace(/^[\s(`'"]+/, '');
    const groupStart = Math.max(js.lastIndexOf('{', m.index), js.lastIndexOf('}', m.index));
    const before = js.slice(groupStart + 1, m.index);
    const argExpr = arg.split(/[;{}]/)[0];
    if (/^(blob|data):/i.test(head) || argExpr.includes('createObjectURL(') || before.includes('createObjectURL(')) hits.push(js.slice(Math.max(0, m.index - 60), m.index + 60));
  }
  return hits;
}

describe('blobWorkers (the scan below)', () => {
  // The three shapes from the sweep (scratch t16-sweep/cspdos/rx.mjs), which the old regex missed, plus a direct one.
  test.each([
    ['Vite inline template', 'objURL = blob && (self.URL || self.webkitURL).createObjectURL(blob);\n if (!objURL) throw \'\'\n const worker = new Worker(objURL, {type: "module"});'],
    ['Vite inline, minified', 'try{if(n=r&&(self.URL||self.webkitURL).createObjectURL(r),!n)throw``;let e=new Worker(n,{type:`module`});return e}catch{return 1}'],
    ['data: worker', 'return new Worker(`data:text/javascript;charset=utf-8,`+encodeURIComponent(t),{type:`module`})'],
    ['blob: literal', 'const w = new SharedWorker("blob:https://app.example/1")'],
    ['createObjectURL as the argument', 'const w = new Worker(URL.createObjectURL(new Blob([s])), { type: "module" })'],
  ])('flags %s', (_name, js) => expect(blobWorkers(js)).toHaveLength(1));

  test('does not flag an /assets/ module Worker, or createObjectURL in another statement group', () => {
    const ok = 'function a(b){const u=URL.createObjectURL(b);img.src=u}function g(){return new Worker(r(`/assets/parse-worker-x.js`),{type:`module`})}';
    expect(blobWorkers(ok)).toEqual([]);
  });
});

// The parse guard's Worker is a module Worker the bundler emits under /assets/ (the page's script-src), never a blob: worker.
describe('dist/ ships the parse Worker as an /assets/ module', () => {
  const built = existsSync(join(DIST, 'client', 'assets'));
  test.skipIf(!built)('parse-worker is its own file under assets/ and the document view creates it from that URL', () => {
    const assets = join(DIST, 'client', 'assets');
    const names = readdirSync(assets);
    const worker = names.find((n) => /^parse-worker-.*\.js$/.test(n));
    expect(worker).toBeDefined();
    const view = names.filter((n) => /^DocumentView-.*\.js$/.test(n)).map((n) => readFileSync(join(assets, n), 'utf8')).join('\n');
    expect(view).toContain(worker);
    expect(view).toMatch(/type:\s*["'`]module["'`]/);
    for (const f of files(join(DIST, 'client'))) {
      if (f.endsWith('.js')) expect(blobWorkers(readFileSync(f, 'utf8')), f).toEqual([]);
    }
  });
});

// R93: the document view (Milkdown, ProseMirror, CodeMirror, DOMPurify) is a chunk of its own under /assets/, so the
// sign-in and PR-list pages never download it. R96: the highlighter (lowlight/highlight.js) ships only in the Worker.
// Each marker is checked to be present where the code really is, so a marker that stops matching fails this test too.
const VIEW_MARKERS = { Milkdown: 'MILKDOWN', ProseMirror: 'ProseMirror', CodeMirror: 'cm-scroller', 'CodeMirror gutters': 'cm-gutters', DOMPurify: 'SAFE_FOR_TEMPLATES' };
const HIGHLIGHTER_MARKERS = { 'highlight.js': 'registerLanguage', 'highlight.js auto': 'highlightAuto', lowlight: 'Unknown language' };

/** The entry chunk and every chunk it imports statically: what loads before any file is opened. */
function eagerChunks(client) {
  const html = readFileSync(join(client, 'index.html'), 'utf8');
  const todo = [...html.matchAll(/<script[^>]+src="\/assets\/([^"]+\.js)"/g)].map((m) => m[1]);
  const seen = new Set();
  while (todo.length) {
    const name = todo.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const js = readFileSync(join(client, 'assets', name), 'utf8');
    for (const m of js.matchAll(/(?:^|[;\s}])import\s*(?:[\w$*{},\s]+from\s*)?["']\.\/([^"']+\.js)["']/g)) todo.push(m[1]);
  }
  return [...seen];
}

describe('dist/ loads the document view and the highlighter only where they are used', () => {
  const client = join(DIST, 'client');
  const built = existsSync(join(client, 'assets'));
  test.skipIf(!built)('DocumentView is its own chunk under /assets/, not loaded by the entry, and holds the editor libraries', () => {
    const names = readdirSync(join(client, 'assets'));
    const view = names.find((n) => /^DocumentView-[\w-]+\.js$/.test(n));
    expect(view, names.join(', ')).toBeDefined();
    const eager = eagerChunks(client);
    expect(eager.length).toBeGreaterThan(0);
    expect(eager).not.toContain(view);
    const lazy = names.filter((n) => n.endsWith('.js') && !eager.includes(n) && !/^parse-worker-/.test(n));
    const lazyText = lazy.map((n) => readFileSync(join(client, 'assets', n), 'utf8')).join('\n');
    const eagerText = eager.map((n) => readFileSync(join(client, 'assets', n), 'utf8')).join('\n');
    for (const [lib, marker] of Object.entries(VIEW_MARKERS)) {
      expect(lazyText.includes(marker), `${lib} marker ${marker} in the lazy chunks`).toBe(true);
      expect(eagerText.includes(marker), `${lib} marker ${marker} in the entry`).toBe(false);
    }
    // the entry only refers to the chunk by its /assets/ name (a dynamic import)
    expect(eagerText).toContain(view);
  });

  test.skipIf(!built)('the highlighter is in the parse Worker only: not in the entry, not in the document view', () => {
    const names = readdirSync(join(client, 'assets'));
    const worker = readFileSync(join(client, 'assets', names.find((n) => /^parse-worker-.*\.js$/.test(n))), 'utf8');
    const page = names.filter((n) => n.endsWith('.js') && !/^parse-worker-/.test(n)).map((n) => readFileSync(join(client, 'assets', n), 'utf8')).join('\n');
    for (const [lib, marker] of Object.entries(HIGHLIGHTER_MARKERS)) {
      expect(worker.includes(marker), `${lib} marker ${marker} in the Worker`).toBe(true);
      expect(page.includes(marker), `${lib} marker ${marker} in a page chunk`).toBe(false);
    }
  });
});
