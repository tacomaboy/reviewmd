// Registers Review-MD's GitHub App with GitHub's manifest flow and stores the sign-in secrets.
//   node scripts/setup-github-app.mjs --dev --url http://localhost:5173
//   node scripts/setup-github-app.mjs --prod --url https://reviewmd.example
// Needs a browser and a GitHub login, so only the pure parts below are unit tested.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { USER_AGENT } from './user-agent.mjs';

export { USER_AGENT };

const USAGE = 'Usage: node scripts/setup-github-app.mjs --dev|--prod --url <origin> [--name <app name>]';

export function parseArgs(argv) {
  let mode = null;
  let url = null;
  let name = 'Review-MD';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dev' || a === '--prod') {
      if (mode && mode !== a.slice(2)) throw new Error('Choose either --dev or --prod, not both.\n' + USAGE);
      mode = a.slice(2);
    } else if (a === '--url') {
      url = argv[++i];
    } else if (a === '--name') {
      name = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${a}\n${USAGE}`);
    }
  }
  if (!mode) throw new Error('Pass --dev or --prod.\n' + USAGE);
  if (!url) throw new Error('Pass --url <origin>.\n' + USAGE);
  if (!name) throw new Error('--name needs a value.\n' + USAGE);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Not a valid address: ${url}\n${USAGE}`);
  }
  if (parsed.protocol !== 'https:' && !(mode === 'dev' && parsed.protocol === 'http:')) {
    throw new Error('--url must start with https:// (http:// is only allowed with --dev).');
  }
  return { mode, origin: parsed.origin, name };
}

/**
 * The GitHub App manifest. `redirectUrl` is the local address GitHub sends the browser back to.
 * There is no `hook_attributes`: Review-MD never receives webhooks, and GitHub requires any webhook address in a
 * manifest to be reachable from the public internet even when the webhook is switched off, so a `localhost` address
 * there makes it refuse the whole manifest.
 */
export function buildManifest({ mode, origin, name = 'Review-MD', redirectUrl }) {
  const callbacks = [`${origin}/api/auth/callback`];
  const local = 'http://localhost:5173/api/auth/callback';
  if (mode === 'dev' && !callbacks.includes(local)) callbacks.push(local);
  return {
    name,
    url: origin,
    redirect_url: redirectUrl,
    callback_urls: callbacks,
    request_oauth_on_install: false,
    setup_on_update: false,
    public: true,
    default_permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    default_events: [],
  };
}

/** Writes `.dev.vars` readable by the owner only (the file holds the app secret and session key). */
export function writeDevVars(path, text, write = writeFileSync) {
  write(path, text, { mode: 0o600 });
}

/** Merges values into existing `.dev.vars` text, keeping unrelated lines and replacing known keys. */
export function renderDevVars(existing, values) {
  const keys = Object.keys(values);
  const lines = existing === '' ? [] : existing.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const seen = new Set();
  const out = lines.map((line) => {
    const m = /^([A-Z0-9_]+)=/.exec(line);
    if (m && keys.includes(m[1])) {
      seen.add(m[1]);
      return `${m[1]}=${values[m[1]]}`;
    }
    return line;
  });
  for (const k of keys) if (!seen.has(k)) out.push(`${k}=${values[k]}`);
  return out.join('\n') + '\n';
}

export function checklist(mode) {
  const items = [
    'Open the new app\'s settings on GitHub (Settings > Developer settings > GitHub Apps) and check:',
    '  1. "Expiring user authorization tokens" is on (Optional features).',
    '  2. "Request user authorization (OAuth) during installation" is off.',
    '  3. Webhook is not active (the app is created without one).',
  ];
  if (mode === 'dev') items.push('  4. "Enable Device Flow" is on (needed by scripts/get-app-user-token.mjs).');
  items.push(
    `  ${mode === 'dev' ? 5 : 4}. Install the app on the repositories or test organization you want to review.`,
    `Then restart ${mode === 'dev' ? 'npm run dev' : 'the deployed Worker (npm run deploy)'}.`,
  );
  return items.join('\n');
}

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function startPage(manifest, state) {
  return `<!doctype html><meta charset="utf-8"><title>Create the Review-MD app</title>
<form id="f" method="post" action="https://github.com/settings/apps/new?state=${encodeURIComponent(state)}">
<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
<noscript><button>Continue to GitHub</button></noscript></form>
<script>document.getElementById('f').submit()</script>`;
}

function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {
    /* the address is printed anyway */
  }
}

async function waitForManifestCode(buildManifestFor, state) {
  return new Promise((resolve, reject) => {
    let manifest;
    const server = createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/start') {
        res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; form-action https://github.com" });
        res.end(startPage(manifest, state));
      } else if (u.pathname === '/done') {
        const got = u.searchParams.get('state') ?? '';
        const code = u.searchParams.get('code');
        if (got.length !== state.length || got !== state || !code) {
          res.writeHead(400).end('That did not look right. Run the setup script again.');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' }).end('Done. You can close this tab and go back to the terminal.');
        clearTimeout(timer);
        server.close();
        resolve(code);
      } else {
        res.writeHead(404).end();
      }
    });
    const timer = setTimeout(() => {
      server.close();
      reject(new Error('Timed out waiting for GitHub (10 minutes).'));
    }, 600_000);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      manifest = buildManifestFor(`http://127.0.0.1:${port}/done`);
      const start = `http://127.0.0.1:${port}/start`;
      console.log(`Opening ${start} in your browser. If nothing opens, paste that address into your browser.`);
      openBrowser(start);
    });
  });
}

async function convert(code) {
  const res = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: 'POST',
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': USER_AGENT },
  });
  if (!res.ok) throw new Error(`GitHub would not finish creating the app (HTTP ${res.status}).`);
  const b = await res.json();
  // The private key and webhook secret in this response are not used by Review-MD, so they are dropped here.
  return { slug: b.slug, clientId: b.client_id, clientSecret: b.client_secret, htmlUrl: b.html_url };
}

function putSecret(name, value) {
  return new Promise((resolve, reject) => {
    const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
    const p = spawn(process.execPath, [wrangler, 'secret', 'put', name], { stdio: ['pipe', 'ignore', 'inherit'] });
    p.on('error', reject);
    p.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`wrangler secret put ${name} failed (${c}).`))));
    p.stdin.end(value);
  });
}

async function main() {
  const { mode, origin, name } = parseArgs(process.argv.slice(2));
  const state = randomBytes(24).toString('base64url');
  const code = await waitForManifestCode((redirectUrl) => buildManifest({ mode, origin, name, redirectUrl }), state);
  const app = await convert(code);
  const sessionKey = randomBytes(32).toString('base64url');
  const values = {
    GITHUB_APP_CLIENT_ID: app.clientId,
    GITHUB_APP_CLIENT_SECRET: app.clientSecret,
    GITHUB_APP_SLUG: app.slug,
    SESSION_KEY: sessionKey,
  };
  if (mode === 'dev') {
    const path = fileURLToPath(new URL('../.dev.vars', import.meta.url));
    writeDevVars(path, renderDevVars(existsSync(path) ? readFileSync(path, 'utf8') : '', values));
    console.log('Saved the app\'s sign-in details to .dev.vars (not shown here, never committed).');
  } else {
    for (const [k, v] of Object.entries(values)) await putSecret(k, v);
    console.log('Saved the app\'s sign-in details as Worker secrets.');
  }
  console.log(`\nCreated the GitHub App "${app.slug}": ${app.htmlUrl}\n`);
  console.log(checklist(mode));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  });
}
