import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

// F-27, R265: the security pins in CLAUDE.md and spec 9.1(14), checked on every `npm test` against package.json and the
// committed lockfile (what `npm ci` installs). Nothing here installs or regenerates anything.
const read = (p) => JSON.parse(readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8'));
const text = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

const EXACT = /^\d+\.\d+\.\d+$/;
const MILKDOWN = '7.23.1';
/** Lowest allowed version of every installed copy (a nested older copy counts too). */
const FLOORS = { 'prosemirror-view': '1.42.3', dompurify: '3.4.17', mermaid: '11.16.1' };
/** The one major version allowed. */
const MAJORS = { '@cloudflare/vite-plugin': 1, wrangler: 4 };

/** -1, 0 or 1. A pre-release counts as lower than its release. */
function compare(a, b) {
  const parse = (v) => { const [core, pre] = v.split('-', 2); return { parts: core.split('.').map(Number), pre: pre !== undefined }; };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.parts[i] !== y.parts[i]) return x.parts[i] < y.parts[i] ? -1 : 1;
  return x.pre === y.pre ? 0 : x.pre ? -1 : 1;
}

/** Every installed copy of `name` in a lockfile v3, as `[path, version]`. */
function copies(lock, name) {
  return Object.entries(lock.packages ?? {})
    .filter(([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`))
    .map(([path, entry]) => [path, entry.version]);
}

/** What breaks a pin, in plain words; empty when every pin holds. */
function pinFailures(pkg, lock) {
  const failures = [];
  for (const field of ['dependencies', 'devDependencies', 'overrides']) {
    for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
      if (typeof spec !== 'string' || !EXACT.test(spec)) failures.push(`${field}: ${name} is "${spec}", not an exact version`);
      else if (field !== 'overrides' && lock.packages?.[`node_modules/${name}`]?.version !== spec) failures.push(`${name}: the lockfile does not install ${spec}`);
    }
  }
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (/(^|\/)node_modules\/@milkdown\/[^/]+$/.test(path) && entry.version !== MILKDOWN) failures.push(`${path} is ${entry.version}, not ${MILKDOWN}`);
  }
  for (const [name, floor] of Object.entries(FLOORS)) {
    const found = copies(lock, name);
    if (found.length === 0) failures.push(`${name} is not installed`);
    for (const [path, version] of found) if (compare(version, floor) < 0) failures.push(`${path} is ${version}, below ${floor}`);
  }
  for (const [name, major] of Object.entries(MAJORS)) {
    const found = copies(lock, name);
    if (found.length === 0) failures.push(`${name} is not installed`);
    for (const [path, version] of found) if (Number(version.split('.')[0]) !== major) failures.push(`${path} is ${version}, not ${major}.x`);
  }
  return failures;
}

describe('security pins (F-27)', () => {
  test('package.json and package-lock.json keep every pin', () => {
    expect(pinFailures(read('../package.json'), read('../package-lock.json'))).toEqual([]);
  });

  test('the lockfile is the one npm ci reads, and the milkdown kit is a direct, exact dependency', () => {
    const lock = read('../package-lock.json');
    expect(lock.lockfileVersion).toBe(3);
    expect(read('../package.json').dependencies['@milkdown/kit']).toBe(MILKDOWN);
    expect(copies(lock, '@milkdown/prose').map(([, v]) => v)).toEqual([MILKDOWN]);
  });

  test('each kind of broken pin is caught', () => {
    const pkg = {
      dependencies: { '@milkdown/kit': '^7.23.1', dompurify: '3.4.16', mermaid: '11.16.0' },
      devDependencies: { wrangler: '5.0.0', '@cloudflare/vite-plugin': '~1.70.2' },
      overrides: { katex: '>=0.19.1' },
    };
    const lock = {
      packages: {
        'node_modules/@milkdown/kit': { version: '7.23.2' },
        'node_modules/@milkdown/prose': { version: '7.23.1' },
        'node_modules/x/node_modules/@milkdown/core': { version: '7.21.3' },
        'node_modules/prosemirror-view': { version: '1.44.0' },
        'node_modules/@milkdown/prose/node_modules/prosemirror-view': { version: '1.41.3' },
        'node_modules/dompurify': { version: '3.4.16' },
        'node_modules/mermaid': { version: '11.16.0-rc.1' },
        'node_modules/wrangler': { version: '5.0.0' },
        'node_modules/@cloudflare/vite-plugin': { version: '1.70.2' },
        'node_modules/@cloudflare/vite-plugin/node_modules/wrangler': { version: '3.114.0' },
      },
    };
    expect(pinFailures(pkg, lock)).toEqual([
      'dependencies: @milkdown/kit is "^7.23.1", not an exact version',
      'mermaid: the lockfile does not install 11.16.0',
      'devDependencies: @cloudflare/vite-plugin is "~1.70.2", not an exact version',
      'overrides: katex is ">=0.19.1", not an exact version',
      'node_modules/@milkdown/kit is 7.23.2, not 7.23.1',
      'node_modules/x/node_modules/@milkdown/core is 7.21.3, not 7.23.1',
      'node_modules/@milkdown/prose/node_modules/prosemirror-view is 1.41.3, below 1.42.3',
      'node_modules/dompurify is 3.4.16, below 3.4.17',
      'node_modules/mermaid is 11.16.0-rc.1, below 11.16.1',
      'node_modules/wrangler is 5.0.0, not 4.x',
      'node_modules/@cloudflare/vite-plugin/node_modules/wrangler is 3.114.0, not 4.x',
    ]);
  });

  test('versions compare by number, and a pre-release is below its release', () => {
    expect(compare('1.42.3', '1.42.3')).toBe(0);
    expect(compare('1.42.10', '1.42.3')).toBe(1);
    expect(compare('1.9.0', '1.42.3')).toBe(-1);
    expect(compare('2.0.0', '1.99.99')).toBe(1);
    expect(compare('3.4.17-beta.1', '3.4.17')).toBe(-1);
  });

  test('Dependabot never proposes moving the pinned editor, or a pinned tool to a new major', () => {
    const config = text('../.github/dependabot.yml');
    const npm = config.slice(config.indexOf('package-ecosystem: npm'), config.indexOf('package-ecosystem: github-actions'));
    expect(npm).toMatch(/ignore:\n(\s+- dependency-name: .+\n(\s+update-types: .+\n)?)+/);
    expect(npm).toContain('- dependency-name: "@milkdown/*"\n');
    for (const name of ['dompurify', 'mermaid', '@cloudflare/vite-plugin', 'wrangler']) {
      expect(npm).toContain(`- dependency-name: "${name}"\n        update-types: ["version-update:semver-major"]\n`);
    }
  });
});
