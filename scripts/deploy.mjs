// Deploys both Workers with the real origins from REVIEWMD_APP_ORIGIN / REVIEWMD_VAULT_ORIGIN.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const LOOPBACK = /^(localhost|.*\.localhost|127(\.\d+){3}|\[::1?\]|0\.0\.0\.0)$/i;

/** Plain-language problems that make a deploy unsafe; empty when both origins are real https addresses. */
export function checkDeployEnv(env = process.env) {
  const problems = [];
  for (const [name, label] of [['REVIEWMD_APP_ORIGIN', 'app'], ['REVIEWMD_VAULT_ORIGIN', 'key vault']]) {
    const value = env[name];
    if (!value) {
      problems.push(`Set ${name} to the public https address of the ${label} before deploying.`);
      continue;
    }
    let url;
    try {
      url = new URL(value);
    } catch {
      problems.push(`${name} is not a valid web address.`);
      continue;
    }
    if (url.protocol !== 'https:') problems.push(`The ${label} address (${name}) must start with https://.`);
    else if (LOOPBACK.test(url.hostname)) problems.push(`The ${label} address (${name}) points at this computer. Use the real public address.`);
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const problems = checkDeployEnv();
  if (problems.length > 0) {
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  if (process.argv.includes('--check-only')) process.exit(0);
  const APP_ORIGIN = process.env.REVIEWMD_APP_ORIGIN.replace(/\/+$/, '');
  const VAULT_ORIGIN = process.env.REVIEWMD_VAULT_ORIGIN.replace(/\/+$/, '');
  const run = (args) => {
    const r = spawnSync('npx', ['wrangler', ...args], { stdio: 'inherit', shell: true });
    if (r.status !== 0) process.exit(r.status ?? 1);
  };

  run(['deploy', '--var', `APP_ORIGIN:${APP_ORIGIN}`, '--var', `VAULT_ORIGIN:${VAULT_ORIGIN}`]);
  run(['deploy', '-c', 'vault/wrangler.jsonc']);
}
