// Runs a node script with extra environment variables: node scripts/with-env.mjs NAME=value -- script.js [args]
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const split = args.indexOf('--');
if (split === -1 || split === args.length - 1) {
  console.error('Usage: with-env.mjs NAME=value ... -- <script> [args]');
  process.exit(2);
}

const env = { ...process.env };
for (const assignment of args.slice(0, split)) {
  const eq = assignment.indexOf('=');
  if (eq === -1) {
    console.error(`Expected NAME=value, got ${assignment}`);
    process.exit(2);
  }
  env[assignment.slice(0, eq)] = assignment.slice(eq + 1);
}

const child = spawn(process.execPath, args.slice(split + 1), { stdio: 'inherit', env });
child.on('exit', (code, signal) => {
  process.exitCode = signal ? 1 : (code ?? 1);
});
