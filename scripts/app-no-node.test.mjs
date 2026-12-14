import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

// R87: tsconfig.app.json compiles src/ and shared/ without Node types; nothing there may pull Node in.
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.(ts|tsx)$/.test(name)) yield p;
  }
}

describe('app-compiled files carry no Node types', () => {
  test('no src/ or shared/ file references node types, imports node:, or uses Buffer', () => {
    const hits = [];
    for (const dir of ['src', 'shared']) {
      for (const f of files(join(ROOT, dir))) {
        const text = readFileSync(f, 'utf8');
        if (/reference\s+types=["']node["']/.test(text)) hits.push(`${f}: reference types="node"`);
        if (/from\s+['"]node:/.test(text)) hits.push(`${f}: node: import`);
        if (/\bBuffer\b/.test(text)) hits.push(`${f}: Buffer`);
      }
    }
    expect(hits).toEqual([]);
  });
});
