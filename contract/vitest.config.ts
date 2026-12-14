import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('..', import.meta.url)),
  test: {
    name: 'contract',
    include: ['contract/**/*.contract.test.ts'],
    environment: 'node',
    globalSetup: ['contract/global-setup.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // One file at a time: they share one GitHub account's write budget.
    fileParallelism: false,
  },
});
