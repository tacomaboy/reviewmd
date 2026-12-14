import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { cloudflare } from '@cloudflare/vite-plugin';
import { fileURLToPath } from 'node:url';
import { resolveOrigins } from './scripts/default-origins.mjs';

const origins = resolveOrigins();

export default defineConfig({
  // Where the key vault lives, and this app's own address. Same defaults as the headers and the vault build.
  define: {
    'import.meta.env.REVIEWMD_VAULT_ORIGIN': JSON.stringify(origins.VAULT_ORIGIN),
    'import.meta.env.REVIEWMD_APP_ORIGIN': JSON.stringify(origins.APP_ORIGIN),
  },
  resolve: {
    // The browser build of this package reads entity names through `document`, which a Web Worker does not have; the parse
    // guard's Worker needs the plain table-based build. Same results, so the page uses it too.
    alias: { 'decode-named-character-reference': fileURLToPath(new URL('./node_modules/decode-named-character-reference/index.js', import.meta.url)) },
  },
  // The vault's dev server (vault/vite.config.ts, started alongside this one by the e2e run) uses the default cache folder.
  // Sharing it made each server re-bundle the other's dependencies at startup; a page reloads after that, but the parse
  // Worker cannot, so its imports kept pointing at a bundle that no longer existed and it never loaded in dev.
  cacheDir: 'node_modules/.vite-app',
  plugins: [react(), cloudflare()],
});
