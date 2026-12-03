import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { cloudflare } from '@cloudflare/vite-plugin';
import { resolveOrigins } from './scripts/default-origins.mjs';

const origins = resolveOrigins();

export default defineConfig({
  // Where the key vault lives, and this app's own address. Same defaults as the headers and the vault build.
  define: {
    'import.meta.env.REVIEWMD_VAULT_ORIGIN': JSON.stringify(origins.VAULT_ORIGIN),
    'import.meta.env.REVIEWMD_APP_ORIGIN': JSON.stringify(origins.APP_ORIGIN),
  },
  plugins: [react(), cloudflare()],
});
