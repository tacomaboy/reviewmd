// Gets a GitHub App user token with the device flow, for the live contract tests.
//   node scripts/get-app-user-token.mjs [--client-id <id>]   (or set GITHUB_APP_CLIENT_ID)
// Progress goes to stderr; only the token goes to stdout, so `TOKEN=$(node scripts/get-app-user-token.mjs)` works.
// The App needs "Enable Device Flow" switched on in its settings.
import { fileURLToPath } from 'node:url';
import { USER_AGENT } from './user-agent.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function deviceFlow({ clientId, fetch = globalThis.fetch, log = () => {}, wait = sleep }) {
  const post = async (path, params) => {
    const res = await fetch(`https://github.com${path}`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
      body: new URLSearchParams(params),
    });
    return res.json();
  };
  const dc = await post('/login/device/code', { client_id: clientId });
  if (dc.error || !dc.device_code) throw new Error(`GitHub refused the request: ${dc.error ?? 'unknown error'}`);
  log(`Open ${dc.verification_uri} and enter the code: ${dc.user_code}`);
  let interval = (dc.interval ?? 5) * 1000;
  const deadline = Date.now() + (dc.expires_in ?? 900) * 1000;
  while (Date.now() < deadline) {
    await wait(interval);
    const t = await post('/login/oauth/access_token', {
      client_id: clientId,
      device_code: dc.device_code,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
    if (t.access_token) return t.access_token;
    if (t.error === 'authorization_pending') continue;
    if (t.error === 'slow_down') {
      interval += 5000;
      continue;
    }
    throw new Error(`Sign-in did not finish: ${t.error ?? 'unknown error'}`);
  }
  throw new Error('The code expired before it was used.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--client-id');
  const clientId = (i !== -1 ? process.argv[i + 1] : undefined) ?? process.env.GITHUB_APP_CLIENT_ID;
  if (!clientId) {
    console.error('Pass --client-id <id> or set GITHUB_APP_CLIENT_ID.');
    process.exitCode = 2;
  } else {
    deviceFlow({ clientId, log: (m) => console.error(m) })
      .then((t) => process.stdout.write(t + '\n'))
      .catch((e) => {
        console.error(e instanceof Error ? e.message : String(e));
        process.exitCode = 1;
      });
  }
}
