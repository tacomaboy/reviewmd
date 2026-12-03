import { defineConfig, devices } from '@playwright/test';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './test/e2e/origins';

const env = { REVIEWMD_APP_ORIGIN: E2E_APP_ORIGIN, REVIEWMD_VAULT_ORIGIN: E2E_VAULT_ORIGIN };

export default defineConfig({
  testDir: 'test/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: 'list',
  use: {
    baseURL: E2E_APP_ORIGIN,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  // Dedicated ports: never reuse a server already running on them, since it may belong to another project.
  webServer: [
    {
      command: 'npm run dev:e2e',
      url: E2E_APP_ORIGIN,
      reuseExistingServer: false,
      timeout: 120_000,
      env,
    },
    {
      command: 'npm run dev:vault:e2e',
      url: `${E2E_VAULT_ORIGIN}/keys.html`,
      reuseExistingServer: false,
      timeout: 120_000,
      env,
    },
  ],
});
