import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      { test: { name: 'shared', include: ['shared/**/*.test.ts'], environment: 'node' } },
      { test: { name: 'app', include: ['src/**/*.test.{ts,tsx}'], environment: 'node', setupFiles: ['src/vitest.setup.ts'] } },
      { test: { name: 'sandbox', include: ['sandbox/**/*.test.ts'], environment: 'node' } },
      { test: { name: 'vault', include: ['vault/src/**/*.test.ts'], environment: 'happy-dom', setupFiles: ['vault/vitest.setup.ts'] } },
      { test: { name: 'worker', include: ['worker/**/*.test.ts'], environment: 'node' } },
      { test: { name: 'contract-unit', include: ['contract/**/*.test.ts'], exclude: ['**/*.contract.test.ts', '**/node_modules/**'], environment: 'node' } },
      { test: { name: 'mock-github', include: ['test/mock-github/**/*.test.ts'], environment: 'node' } },
      { test: { name: 'scripts', include: ['scripts/**/*.test.mjs'], environment: 'node' } },
    ],
  },
});
