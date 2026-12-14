import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MAX_LINE = 2000;

import { DEFAULT_ORIGINS, resolveOrigins } from './default-origins.mjs';

export { DEFAULT_ORIGINS, resolveOrigins };

/** Fills {{APP_ORIGIN}} / {{VAULT_ORIGIN}} and rejects lines Cloudflare would drop. */
export function renderHeaders(template, vars) {
  const out = template.replace(/\{\{(\w+)\}\}/g, (_, name) => {
    if (!Object.hasOwn(vars, name)) throw new Error(`Unknown placeholder {{${name}}} in headers template`);
    return vars[name];
  });
  out.split('\n').forEach((line, i) => {
    if (line.length > MAX_LINE) {
      throw new Error(`Headers line ${i + 1} is ${line.length} characters; the limit is ${MAX_LINE}`);
    }
  });
  return out;
}

const targets = [
  ['../public/_headers.template', '../public/_headers'],
  ['../vault/public/_headers.template', '../vault/public/_headers'],
];

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const vars = resolveOrigins();
  for (const [from, to] of targets) {
    const template = readFileSync(new URL(from, import.meta.url), 'utf8');
    writeFileSync(new URL(to, import.meta.url), renderHeaders(template, vars));
  }
}
