// Deploys both Workers with the real origins from REVIEWMD_APP_ORIGIN / REVIEWMD_VAULT_ORIGIN.
import { spawnSync } from 'node:child_process';
import { resolveOrigins } from './write-headers.mjs';

const { APP_ORIGIN, VAULT_ORIGIN } = resolveOrigins();
const run = (args) => {
  const r = spawnSync('npx', ['wrangler', ...args], { stdio: 'inherit', shell: true });
  if (r.status !== 0) process.exit(r.status ?? 1);
};

run(['deploy', '--var', `APP_ORIGIN:${APP_ORIGIN}`, '--var', `VAULT_ORIGIN:${VAULT_ORIGIN}`]);
run(['deploy', '-c', 'vault/wrangler.jsonc']);
