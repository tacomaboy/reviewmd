// Deploys both Workers with the real origins from REVIEWMD_APP_ORIGIN / REVIEWMD_VAULT_ORIGIN.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveOrigins } from './default-origins.mjs';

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
    // The Worker compares the browser's Origin header and GitHub's return address with this exactly, so a path, a query,
    // a fragment or a user name would turn every sign-in and every change away. A trailing slash is fine.
    else if (url.href !== `${url.origin}/`) {
      problems.push(`The ${label} address (${name}) must be only https:// and the host name, like https://reviewmd.example.com, with nothing after it.`);
    }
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
  // The same bare origins the build baked in (vite.config.ts, write-headers.mjs).
  const { APP_ORIGIN, VAULT_ORIGIN } = resolveOrigins();
  const run = (args) => {
    const r = spawnSync('npx', ['wrangler', ...args], { stdio: 'inherit', shell: true });
    if (r.status !== 0) process.exit(r.status ?? 1);
  };

  run(['deploy', '--var', `APP_ORIGIN:${APP_ORIGIN}`, '--var', `VAULT_ORIGIN:${VAULT_ORIGIN}`]);
  run(['deploy', '-c', 'vault/wrangler.jsonc']);
}
