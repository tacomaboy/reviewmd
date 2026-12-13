import { execFileSync } from 'node:child_process';
import { E2E_APP_ORIGIN, E2E_VAULT_ORIGIN } from './origins';

// Specs that need the real CSP (render.spec.ts, hostile-input.spec.ts, own-key-built.spec.ts) serve the built app, and
// F-54 the built vault too; build both once per run, with the e2e origins. This overwrites dist/ (rebuild with
// `npm run build` before deploying).
export default function globalSetup(): void {
  const env = { ...process.env, REVIEWMD_APP_ORIGIN: E2E_APP_ORIGIN, REVIEWMD_VAULT_ORIGIN: E2E_VAULT_ORIGIN };
  execFileSync(process.execPath, ['scripts/build-sandbox.mjs'], { env, stdio: 'inherit' });
  execFileSync(process.execPath, ['scripts/write-headers.mjs'], { env, stdio: 'inherit' });
  execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], { env, stdio: 'inherit' });
  execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--config', 'vault/vite.config.ts'], { env, stdio: 'inherit' });
}
