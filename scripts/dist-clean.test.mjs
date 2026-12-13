import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

// The mock GitHub is test-only. If any of these strings reaches a build, something imported it.
const FORBIDDEN = ['mock-github', 'localhost:5199', 'octo-e2e'];
const DIST = fileURLToPath(new URL('../dist', import.meta.url));
const CLIENT = join(DIST, 'client');
const SANDBOX = join(CLIENT, 'sandbox');
const MERMAID_BUNDLE = join(SANDBOX, 'mermaid-sandbox.js');

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else yield p;
  }
}

function* appScripts() {
  for (const root of [CLIENT, join(DIST, 'vault')]) {
    for (const f of files(root)) {
      if (/\.m?js$/.test(f) && !f.startsWith(SANDBOX + sep)) yield f;
    }
  }
}

describe('dist/ holds no mock GitHub', () => {
  const built = existsSync(DIST);
  if (distState(built, process.env) === "skip") console.warn("dist-clean: dist/ is absent, run \"npm run build\" first; skipping.");
  distTest(built)('no file in dist/ mentions the mock, its port or its test user', () => {
    const hits = [];
    for (const f of files(DIST)) {
      const text = readFileSync(f, 'utf8');
      for (const bad of FORBIDDEN) if (text.includes(bad)) hits.push(`${f}: ${bad}`);
    }
    expect(hits).toEqual([]);
  });
});

// R88: the Markdown renderer omits micromark-extension-math's HTML extension. Mermaid bundles KaTeX in the sandbox.
describe('dist/ holds no katex outside the Mermaid sandbox bundle', () => {
  const built = existsSync(DIST);
  distTest(built)('only the sandbox bundle may mention katex', () => {
    const hits = [];
    for (const f of files(DIST)) {
      if (f !== MERMAID_BUNDLE && /katex/i.test(readFileSync(f, 'utf8'))) hits.push(f);
    }
    expect(hits).toEqual([]);
  });
});

describe('dist/ holds Mermaid only in the sandbox bundle', () => {
  const built = existsSync(DIST);
  const markers = /getRegisteredDiagramsMetadata|suppressErrorRendering/;
  distTest(built)('Mermaid code stays out of the app, Worker and vault bundles', () => {
    const hits = [];
    for (const f of files(DIST)) {
      if (f !== MERMAID_BUNDLE && markers.test(readFileSync(f, 'utf8'))) hits.push(f);
    }
    expect(hits).toEqual([]);
    expect(readFileSync(MERMAID_BUNDLE, 'utf8')).toMatch(markers);
  });

  // Mermaid's bundled dependencies may reference Worker constructors, including blob Worker code. The opaque
  // sandbox and its CSP block their use (write-headers.test.mjs). Ship no separate Worker script or other JS here.
  distTest(built)('the sandbox ships only the Mermaid bundle as JavaScript', () => {
    expect([...files(SANDBOX)].filter((f) => /\.m?js$/.test(f))).toEqual([MERMAID_BUNDLE]);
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
  distTest(built)('none of their identifying strings appear in any built file', () => {
    const hits = [];
    for (const f of files(DIST)) {
      const text = readFileSync(f, 'utf8');
      for (const marker of MILKDOWN_COMPONENT_MARKERS) if (text.includes(marker)) hits.push(`${f}: ${marker}`);
    }
    expect(hits).toEqual([]);
  });
});

/**
 * N4: in CI this suite runs after `npm run build` (ci.yml) and a missing dist/ is a failure there; locally it is skipped
 * with a warning.
 */
export function distState(built, env) {
  if (built) return 'run';
  return env.CI ? 'fail' : 'skip';
}

/** `test` for a check against dist/: as is when built; skipped locally and failing in CI when not (N4). */
function distTest(built) {
  const state = distState(built, process.env);
  if (state === 'run') return test;
  if (state === 'skip') return test.skip;
  return (name) => test(name, () => { throw new Error('dist/ is missing: CI runs this file after npm run build'); });
}

// Every way a bundle can construct a Worker: `new [x.]Worker(` / `new [x.]SharedWorker(`, Reflect.construct, and any other
// mention of the constructor as a value (an alias such as `const W=Worker`). `typeof Worker` and `instanceof Worker` are reads.
const NEW_WORKER = /new\s+(?:[\w$]+\s*(?:\.|\[\s*["'`])\s*)*(?:Shared)?Worker\b\s*["'`]?\s*\]?\s*\(/g;
const REFLECT = /Reflect\s*(?:\.|\[\s*["'`])\s*construct\b[^)]{0,80}?\b(?:Shared)?Worker\b/g;
const ALIAS = /(?:^|[=,:(?&|]|\breturn)\s*(?:[\w$]+\s*\.\s*)*(?:Shared)?Worker\b(?!\s*[.(\w$])/g;

/** The argument text of the call whose "(" is at `open`: balanced over (), [] and {}, strings skipped, comments dropped. */
function argumentAt(js, open) {
  let depth = 0;
  let out = '';
  for (let i = open; i < js.length; i++) {
    const c = js[i];
    if (c === '/' && js[i + 1] === '*') { const end = js.indexOf('*/', i + 2); i = end === -1 ? js.length : end + 1; continue; }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < js.length && js[j] !== c) j += js[j] === '\\' ? 2 : 1;
      out += js.slice(i, j + 1);
      i = j;
      continue;
    }
    if ('([{'.includes(c)) depth++;
    if (')]}'.includes(c)) depth--;
    out += c;
    if (depth === 0) return out;
  }
  return out;
}

/** Every place in `js` that constructs a Worker or SharedWorker, or takes the constructor as a value. */
export function workerSites(js) {
  const sites = [];
  for (const m of js.matchAll(NEW_WORKER)) sites.push({ kind: 'new', at: m.index, arg: argumentAt(js, m.index + m[0].length - 1) });
  for (const m of js.matchAll(REFLECT)) sites.push({ kind: 'reflect', at: m.index, arg: js.slice(m.index, m.index + 200) });
  for (const m of js.matchAll(ALIAS)) {
    const before = js.slice(Math.max(0, m.index - 12), m.index + 1);
    if (/(?:typeof|instanceof)\s*$/.test(before) || /typeof\s|instanceof\s/.test(js.slice(m.index, m.index + m[0].length))) continue;
    if (sites.some((s) => s.kind === 'reflect' && m.index >= s.at && m.index < s.at + 200)) continue;
    sites.push({ kind: 'alias', at: m.index, arg: '' });
  }
  return sites;
}

/**
 * ci-lazy-e2e #1: every mention of the Worker or SharedWorker constructor's name, as code or in a string (`self["Worker"]`),
 * however it is used: an alias in any position (destructuring, `extends`, an array) is a mention too. The app and vault must
 * have exactly one, the parse Worker's construction.
 */
export function workerTokens(js) {
  return [...js.matchAll(/(?<![\w$])(?:Shared)?Worker(?![\w$])/g)].length;
}

/**
 * ci-lazy-e2e #1: true when the file's one Worker construction is `new Worker(F(V), {type: 'module'})`, where V is assigned
 * the /assets/parse-worker-….js address and F is a function that goes through a Trusted Types policy's createScriptURL.
 */
export function parseWorkerSite(js) {
  const sites = workerSites(js);
  if (sites.length !== 1 || sites[0].kind !== 'new') return false;
  const m = /^\(\s*([\w$]+)\s*\(\s*([\w$]+)\s*\)\s*,\s*\{\s*type\s*:\s*["'`]module["'`]\s*\}\s*\)$/.exec(sites[0].arg);
  if (!m) return false;
  const esc = (n) => n.replace(/\$/g, '\\$');
  const url = new RegExp(`(?:^|[^\\w$.])${esc(m[2])}\\s*=\\s*["'\`]/assets/parse-worker-[\\w-]+\\.js["'\`]`);
  const policy = new RegExp(`function\\s+${esc(m[1])}\\s*\\([^)]*\\)\\s*\\{[^}]*createPolicy\\([^}]*createScriptURL`);
  return url.test(js) && policy.test(js);
}

const BLOBBY = /\b(?:blob|data):|createObjectURL/i;

/**
 * Sweep S17(a), N4: Worker constructions that can run a blob: or data: script. Flags every Reflect.construct or alias of
 * the constructor; every construction whose argument holds a blob: or data: address or createObjectURL (however written,
 * however far in); one whose argument is a variable assigned such a value earlier in the file; and one with
 * createObjectURL anywhere in its enclosing blocks (Vite's inline-worker template). createObjectURL elsewhere is fine.
 */
export function blobWorkers(js) {
  const hits = [];
  for (const site of workerSites(js)) {
    const where = js.slice(Math.max(0, site.at - 60), site.at + 60);
    if (site.kind !== 'new' || BLOBBY.test(site.arg)) { hits.push(where); continue; }
    const name = /^\(\s*([\w$]+)\s*[,)]/.exec(site.arg)?.[1];
    if (name) {
      const assigned = [...js.slice(0, site.at).matchAll(new RegExp(`(?:^|[^\\w$.])${name.replace(/\$/g, '\\$')}\\s*=\\s*([^;]{0,400})`, 'g'))];
      if (assigned.some((a) => BLOBBY.test(a[1]))) { hits.push(where); continue; }
    }
    // The blocks that enclose the construction, outward to the function that holds it. Braces are counted naively, so an
    // unbalanced brace in a string or regex literal could carry the scan out of the function and across the whole bundle
    // (it once reached the image loader's createObjectURL 194 KB away). Vite's inline-worker template keeps
    // createObjectURL within a few hundred characters of the construction, so the scan stops 2,000 characters back.
    let depth = 0;
    let from = site.at;
    for (let i = site.at - 1, opened = 0, floor = Math.max(0, site.at - 2000); i >= floor && opened < 4; i--) {
      if (js[i] === '}') depth++;
      else if (js[i] === '{') {
        if (depth === 0) { opened++; from = i; } else depth--;
      }
    }
    if (js.slice(from, site.at).includes('createObjectURL')) hits.push(where);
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

  test('an unbalanced brace in a regex literal does not carry the scan to a distant createObjectURL', () => {
    // Read backwards, the regex's `{` pairs with the object's `}`, so the object's own `{` looks like an enclosing block,
    // and the scan's span then covers function a.
    const far = 'var re={except:/^\\s*({|else\\b)/};function a(b){const u=URL.createObjectURL(b);img.src=u}'
      + `${'var pad=1;'.repeat(400)}var M=\`/assets/parse-worker-x.js\`,P=()=>new Worker(r(M),{type:\`module\`});`;
    expect(blobWorkers(far)).toEqual([]);
    // the same shape within the template's reach is still flagged
    const near = 'try{if(n=r&&(self.URL||self.webkitURL).createObjectURL(r),!n)throw``;let e=new Worker(q(n),{type:`module`});return e}catch{return 1}';
    expect(blobWorkers(near)).toHaveLength(1);
  });

  // N4: the variants the fix round 1 re-verification found the scan missed (worker-csp #4).
  test.each([
    ['self.Worker', 'const w = new self.Worker(URL.createObjectURL(b))'],
    ['window.Worker with a blob: literal', 'const w = new window.Worker("blob:https://app.example/1")'],
    ['globalThis.SharedWorker with a data: literal', 'const w = new globalThis.SharedWorker("data:,x")'],
    ['an alias of Worker', 'const W=Worker;new W(URL.createObjectURL(b))'],
    ['Reflect.construct', 'Reflect.construct(Worker,[URL.createObjectURL(b)])'],
    ['new URL("blob:…")', 'new Worker(new URL("blob:https://app.example/1"))'],
    ['a blob: address held in a variable', 'const u="blob:https://app.example/1";foo();new Worker(u)'],
    ['a data: address held in a variable', 'let u = `data:text/javascript,1`; go(); const w = new Worker(u, {type:"module"})'],
    ['createObjectURL, then a nested block', 'function f(b){const u=URL.createObjectURL(b);if(ok){try{return new Worker(u)}catch{}}}'],
    ['createObjectURL with a space before (', 'new Worker(URL.createObjectURL (b))'],
    ['createObjectURL by bracket access', 'new Worker(URL["createObjectURL"](b))'],
    ['a comment before the data: literal', 'new Worker(/*x*/"data:,1")'],
    ['createObjectURL far into the argument', `new Worker(${'x'.repeat(300)} || URL.createObjectURL(b))`],
  ])('flags %s', (_name, js) => expect(blobWorkers(js).length).toBeGreaterThan(0));

  test('workerSites counts every way of making a Worker, so dist can be held to exactly one (the parse Worker)', () => {
    expect(workerSites('new Worker(a);new self.SharedWorker(b);const W=Worker;Reflect.construct(Worker,[c])')).toHaveLength(4);
    expect(workerSites('const p = "parse-worker-x.js"; if (typeof Worker === "undefined") x(); w instanceof Worker')).toHaveLength(0);
  });
});

// N4: what the browser loads before any file is opened, however the bundler writes it.
describe('eagerChunksFrom (the entry and everything it loads eagerly)', () => {
  const files = { 'index.js': '', 'DocumentView-x.js': 'DV', 'other.js': '' };
  const eager = (html, entry) => eagerChunksFrom(html, (name) => (name === 'index.js' ? entry : files[name] ?? ''));
  const html = '<script type="module" src="/assets/index.js"></script>';
  test.each([
    ['a static import', 'import{a}from"./DocumentView-x.js";'],
    ['export * from', 'export*from"./DocumentView-x.js";'],
    ['export { } from', 'export{a as b}from"./DocumentView-x.js";'],
    ['an import after a comment', '/*x*/import"./DocumentView-x.js";'],
  ])('follows %s', (_name, entry) => expect(eager(html, entry)).toContain('DocumentView-x.js'));

  test('follows a modulepreload link and a second script in index.html', () => {
    expect(eager(html + '<link rel="modulepreload" crossorigin href="/assets/DocumentView-x.js">', '')).toContain('DocumentView-x.js');
    expect(eager(html + '<script type="module" src="/assets/DocumentView-x.js"></script>', '')).toContain('DocumentView-x.js');
  });

  test('a dynamic import is not eager', () => {
    expect(eager(html, 'const v=()=>import("./DocumentView-x.js");')).toEqual(['index.js']);
  });

  // ci-lazy-e2e #1: the eager-load forms the scan did not follow.
  test.each([
    ['<link rel=preload as=script>', '<link rel="preload" as="script" href="/assets/DocumentView-x.js">'],
    ['<link rel=prefetch>', '<link rel=prefetch href=/assets/DocumentView-x.js>'],
    ['a multi-token rel', '<link rel="preload modulepreload" href="/assets/DocumentView-x.js">'],
    ['a full-URL modulepreload', '<link rel="modulepreload" href="https://app.example/assets/DocumentView-x.js">'],
    ['a full-URL script', '<script type="module" src="https://app.example/assets/DocumentView-x.js"></script>'],
  ])('follows %s in index.html', (_name, tag) => expect(eager(html + tag, '')).toContain('DocumentView-x.js'));

  test.each([
    ['a comment between import and the specifier', 'import/*x*/"./DocumentView-x.js";'],
    ['a comment between from and the specifier', 'import{a}from/*x*/"./DocumentView-x.js";'],
    ['an absolute /assets/ specifier', 'import"/assets/DocumentView-x.js";'],
  ])('follows %s', (_name, entry) => expect(eager(html, entry)).toContain('DocumentView-x.js'));
});

// ci-lazy-e2e #1: aliases that kept the "exactly one Worker" count at one. The build must name Worker (or SharedWorker)
// exactly once, at a construction that takes the policy-wrapped /assets/parse-worker address.
describe('workerTokens and parseWorkerSite (the single-Worker check)', () => {
  const REAL = 'var x=`/assets/parse-worker-Byqr4Y_w.js`,S=`reviewmd-worker`;function ne(e){let t=globalThis.trustedTypes;return t===void 0?T(e):(te??=t.createPolicy(S,{createScriptURL:T}),te.createScriptURL(e))}var _e=()=>new Worker(ne(x),{type:`module`});';
  test('the real shape: one token, and the construction takes the policy-wrapped /assets/parse-worker address', () => {
    expect(workerTokens(REAL)).toBe(1);
    expect(parseWorkerSite(REAL)).toBe(true);
  });

  test.each([
    ['class extends Worker', 'class W extends Worker{};new W(URL.createObjectURL(b))'],
    ['destructured from globalThis', 'const{Worker:W}=globalThis;new W(u)'],
    ['bracket alias', 'const W=self["Worker"];new W(u)'],
    ['array alias', 'const[W]=[Worker];new W(u)'],
    ['SharedWorker', 'const s=SharedWorker'],
  ])('%s adds a Worker token', (_name, js) => expect(workerTokens(REAL + js)).toBeGreaterThan(1));

  test.each([
    ['a blob: address', 'var _e=()=>new Worker(URL.createObjectURL(b),{type:`module`});'],
    ['an address that is not the policy-wrapped parse Worker', 'var x=`/assets/parse-worker-a.js`;var _e=()=>new Worker(x,{type:`module`});'],
    ['a wrapper that is not the policy', 'var x=`/assets/parse-worker-a.js`;function ne(e){return e}var _e=()=>new Worker(ne(x),{type:`module`});'],
    ['a classic Worker', 'var x=`/assets/parse-worker-a.js`;function ne(e){return t.createPolicy(S,{createScriptURL:T}).createScriptURL(e)}var _e=()=>new Worker(ne(x));'],
  ])('refuses %s', (_name, js) => expect(parseWorkerSite(js)).toBe(false));
});

// N4: in CI this suite runs after `npm run build` and fails, rather than skips, if dist/ is missing.
describe('dist-clean runs for real in CI', () => {
  test('distState: run when built; skip locally when not; fail in CI when not', () => {
    expect(distState(true, {})).toBe('run');
    expect(distState(false, {})).toBe('skip');
    expect(distState(false, { CI: 'true' })).toBe('fail');
    expect(distState(true, { CI: 'true' })).toBe('run');
  });

  test('the CI workflow runs the unit tests (this file among them) after npm run build', () => {
    const steps = readFileSync(fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url)), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- run:'));
    const build = steps.indexOf('- run: npm run build');
    const tests = steps.indexOf('- run: npm test');
    expect(build).toBeGreaterThan(-1);
    expect(tests).toBeGreaterThan(build);
  });
});

// The parse guard's Worker is a module Worker the bundler emits under /assets/ (the page's script-src), never a blob: worker.
describe('dist/ ships the parse Worker as an /assets/ module', () => {
  const built = existsSync(join(DIST, 'client', 'assets'));
  distTest(built)('parse-worker is its own file under assets/ and the document view creates it from that URL', () => {
    const assets = join(DIST, 'client', 'assets');
    const names = readdirSync(assets);
    const worker = names.find((n) => /^parse-worker-.*\.js$/.test(n));
    expect(worker).toBeDefined();
    const view = names.filter((n) => /^DocumentView-.*\.js$/.test(n)).map((n) => readFileSync(join(assets, n), 'utf8')).join('\n');
    expect(view).toContain(worker);
    expect(view).toMatch(/type:\s*["'`]module["'`]/);
    for (const f of appScripts()) {
      expect(blobWorkers(readFileSync(f, 'utf8')), f).toEqual([]);
    }
  });

  distTest(built)('N4: the app and vault construct exactly one Worker: the parse Worker, in the document view chunk', () => {
    const sites = [];
    let tokens = 0;
    let site = '';
    for (const f of appScripts()) {
      const js = readFileSync(f, 'utf8');
      for (const s of workerSites(js)) sites.push(`${f.split(/[\\/]/).pop()} ${s.kind}`);
      const count = workerTokens(js);
      tokens += count;
      if (count > 0) site = js;
    }
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatch(/^DocumentView-[\w-]+\.js new$/);
    // ci-lazy-e2e #1: no alias of the constructor anywhere, and the one construction is the policy-wrapped parse Worker.
    expect(tokens).toBe(1);
    expect(parseWorkerSite(site)).toBe(true);
  });
});

// R93: the document view (Milkdown, ProseMirror, CodeMirror, DOMPurify) is a chunk of its own under /assets/, so the
// sign-in and PR-list pages never download it. R96: the highlighter (lowlight/highlight.js) ships only in the Worker.
// Each marker is checked to be present where the code really is, so a marker that stops matching fails this test too.
const VIEW_MARKERS = { Milkdown: 'MILKDOWN', ProseMirror: 'ProseMirror', CodeMirror: 'cm-scroller', 'CodeMirror gutters': 'cm-gutters', DOMPurify: 'SAFE_FOR_TEMPLATES' };
const HIGHLIGHTER_MARKERS = { 'highlight.js': 'registerLanguage', 'highlight.js auto': 'highlightAuto', lowlight: 'Unknown language' };

/**
 * What loads before any file is opened: every script in index.html, and every link whose rel list holds modulepreload,
 * preload or prefetch (as a path or a full URL under /assets/), and every chunk those import or re-export statically
 * (`import … from`, `import "…"`, `export … from`, after any punctuation or comment, comments inside skipped, relative or
 * /assets/ specifiers), transitively. `read(name)` gives a chunk's text. Dynamic `import(…)` is not followed.
 */
export function eagerChunksFrom(html, read) {
  const ASSET = /^(?:https?:\/\/[^/"'\s>]+)?\/assets\/([^"'\s>]+\.js)$/;
  const attr = (tag, name) => new RegExp(`\\b${name}=(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)?.slice(1).find((v) => v !== undefined) ?? null;
  const asset = (v) => (v === null ? null : ASSET.exec(v)?.[1] ?? null);
  const todo = [
    ...[...html.matchAll(/<script\b[^>]*>/gi)].map((m) => asset(attr(m[0], 'src'))),
    ...[...html.matchAll(/<link\b[^>]*>/gi)]
      .filter((m) => (attr(m[0], 'rel') ?? '').toLowerCase().split(/\s+/).some((r) => ['modulepreload', 'preload', 'prefetch'].includes(r)))
      .map((m) => asset(attr(m[0], 'href'))),
  ].filter(Boolean);
  const seen = new Set();
  while (todo.length) {
    const name = todo.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const code = read(name).replace(/\/\*[\s\S]*?\*\//g, ' ');
    for (const m of code.matchAll(/(?:^|[^\w$.])(?:import|export)\s*(?:[\w$*{},\s]+from\s*)?["'`](?:\.\/|\/assets\/)([^"'`]+\.js)["'`]/g)) todo.push(m[1]);
  }
  return [...seen];
}

/** The entry chunk and every chunk it loads eagerly, in a built client folder. */
function eagerChunks(client) {
  return eagerChunksFrom(readFileSync(join(client, 'index.html'), 'utf8'), (name) => readFileSync(join(client, 'assets', name), 'utf8'));
}

describe('dist/ loads the document view and the highlighter only where they are used', () => {
  const client = join(DIST, 'client');
  const built = existsSync(join(client, 'assets'));
  distTest(built)('DocumentView is its own chunk under /assets/, not loaded by the entry, and holds the editor libraries', () => {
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

  distTest(built)('the highlighter is in the parse Worker only: not in the entry, not in the document view', () => {
    const names = readdirSync(join(client, 'assets'));
    const worker = readFileSync(join(client, 'assets', names.find((n) => /^parse-worker-.*\.js$/.test(n))), 'utf8');
    const page = names.filter((n) => n.endsWith('.js') && !/^parse-worker-/.test(n)).map((n) => readFileSync(join(client, 'assets', n), 'utf8')).join('\n');
    for (const [lib, marker] of Object.entries(HIGHLIGHTER_MARKERS)) {
      expect(worker.includes(marker), `${lib} marker ${marker} in the Worker`).toBe(true);
      expect(page.includes(marker), `${lib} marker ${marker} in a page chunk`).toBe(false);
    }
  });
});
