import { defineConfig } from 'vite';
import { cloudflare } from '@cloudflare/vite-plugin';
import { resolve } from 'node:path';

const root = import.meta.dirname;

export default defineConfig({
  root,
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
