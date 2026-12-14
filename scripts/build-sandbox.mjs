import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

await build({
  entryPoints: [fileURLToPath(new URL('../sandbox/mermaid-sandbox.ts', import.meta.url))],
  outfile: fileURLToPath(new URL('../public/sandbox/mermaid-sandbox.js', import.meta.url)),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  minify: true,
});
