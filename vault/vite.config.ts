import { defineConfig } from 'vite';
import { cloudflare } from '@cloudflare/vite-plugin';
import { resolve } from 'node:path';

const root = import.meta.dirname;

export default defineConfig({
  root,
  // The only origin the gateway frame will take its port from. Never read from a message.
  define: { 'import.meta.env.REVIEWMD_APP_ORIGIN': JSON.stringify(process.env.REVIEWMD_APP_ORIGIN ?? '') },
  plugins: [cloudflare({ configPath: resolve(root, 'wrangler.jsonc') })],
  build: {
    outDir: resolve(root, '../dist/vault'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        gateway: resolve(root, 'gateway.html'),
        keys: resolve(root, 'keys.html'),
      },
    },
  },
});
