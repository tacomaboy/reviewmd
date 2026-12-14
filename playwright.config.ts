import { defineConfig, devices } from '@playwright/test';
import { MOCK_GITHUB_ORIGIN } from './test/mock-github/app';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './test/e2e/origins';

const BROWSERS = [
  { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
  { name: 'webkit', use: { ...devices['Desktop Safari'] } },
];

const env = { REVIEWMD_APP_ORIGIN: E2E_APP_ORIGIN, REVIEWMD_VAULT_ORIGIN: E2E_VAULT_ORIGIN };

export default defineConfig({
  testDir: 'test/e2e',
  // Builds the app once (with the e2e origins) for the specs that serve it under the real CSP.
  globalSetup: './test/e2e/global-setup.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // On CI, test/e2e/print-failures.ts also prints each failed attempt as it ends, so a run cut short keeps them.
  reporter: process.env.CI ? [['list'], ['./test/e2e/print-failures.ts']] : 'list',
  use: {
    baseURL: E2E_APP_ORIGIN,
    trace: 'on-first-retry',
  },
  projects: [
    // R246, R251: RMD_BROWSERS picks the browsers (a comma list, default all three) for a machine where one cannot start.
    ...BROWSERS.filter(({ name }) => (process.env.RMD_BROWSERS ?? 'chromium,firefox,webkit').split(',').map((b) => b.trim()).includes(name)),
    // Spike S8 runs in the installed Google Chrome, only on request (RMD_S8=1): a browser channel cannot be set
    // inside a describe group, and CI has no Chrome. Its tests skip in every other project.
    ...(process.env.RMD_S8 === '1'
      ? [{ name: 'chrome-s8', testMatch: /mermaid\.spec\.ts/, grep: /S8/, use: { ...devices['Desktop Chrome'], channel: 'chrome' } }]
      : []),
  ],
  // Dedicated ports: never reuse a server already running on them, since it may belong to another project.
  webServer: [
    {
      // The mock GitHub the e2e Worker talks to (wrangler.jsonc env `e2e`): fake values, nothing real.
      command: 'node test/mock-github/server.ts',
      url: `${MOCK_GITHUB_ORIGIN}/__health`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      // Writes .dev.vars.e2e first (fake App values the mock accepts, a fresh SESSION_KEY), then starts the app.
      command: 'node scripts/write-e2e-vars.mjs && npm run dev:e2e',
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
