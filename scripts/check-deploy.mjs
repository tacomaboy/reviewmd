import { fileURLToPath } from 'node:url';

/**
 * Registrable domain (the "site"), without a Public Suffix List dependency: `workers.dev` is hardcoded as a public
 * suffix (so `<acct>.workers.dev` is the registrable domain), and for anything else the last two labels are used.
 * That is wrong for suffixes like `co.uk`; use a custom domain on a plain TLD, or extend this list.
 */
export function registrableDomain(hostname) {
  const labels = hostname.toLowerCase().replace(/\.$/, '').split('.');
  if (labels.length >= 3 && labels.slice(-2).join('.') === 'workers.dev') return labels.slice(-3).join('.');
  return labels.slice(-2).join('.');
}

export async function checkDeploy({ appOrigin, vaultOrigin, fetch = globalThis.fetch }) {
  const failures = [];
  const appPaths = ['/#/x', '/some/deep/path'];
  const vaultPaths = ['/', '/index.html', '/sandbox/mermaid.html', '/assets/x.js'];

  // Normalize origins (strip trailing slash)
  appOrigin = appOrigin.replace(/\/$/, '');
  vaultOrigin = vaultOrigin.replace(/\/$/, '');

  // 0. The app and the vault must be the same site: browsers partition a cross-site iframe's storage and
  // BroadcastChannel, which would cut the gateway frame off from the keys page. Ports do not matter.
  try {
    if (registrableDomain(new URL(appOrigin).hostname) !== registrableDomain(new URL(vaultOrigin).hostname)) {
      failures.push('The app and the key vault must be on the same site (for example app.example.com and vault.example.com). Move one of them.');
    }
  } catch {
    failures.push('The app or vault address is not a valid web address');
  }

  // 1. Check app paths for CSP with frame-ancestors 'none'
  for (const path of appPaths) {
    const url = new URL(path, appOrigin).href;
    try {
      const response = await fetch(url, { redirect: 'manual' });
      const csp = response.headers.get('content-security-policy');
      if (!csp || !csp.includes("frame-ancestors 'none'")) {
        failures.push(`${appOrigin}${path} has no Content-Security-Policy with frame-ancestors 'none'`);
      }
    } catch {
      failures.push(`${url} could not be fetched`);
    }
  }

  // 2. Check vault paths should return 404
  for (const path of vaultPaths) {
    const url = new URL(path, vaultOrigin).href;
    try {
      const response = await fetch(url, { redirect: 'manual' });
      if (response.status !== 404) {
        failures.push(`vault host served ${path} (expected 404)`);
      }
    } catch {
      failures.push(`${url} could not be fetched`);
    }
  }

  // 3. Check vault /keys.html
  const keysUrl = new URL('/keys.html', vaultOrigin).href;
  try {
    const response = await fetch(keysUrl, { redirect: 'manual' });
    if (response.status !== 200) {
      failures.push(`vault /keys.html returned ${response.status} (expected 200)`);
    } else {
      const csp = response.headers.get('content-security-policy');
      let frameAncestorsOk = false;
      if (csp) {
        const directives = csp.split(';').map(d => d.trim());
        const frameAncestorDirective = directives.find(d => d.startsWith('frame-ancestors'));
        if (frameAncestorDirective) {
          const value = frameAncestorDirective.slice('frame-ancestors'.length).trim();
          const tokens = value.split(/\s+/).filter(t => t);
          if (tokens.length === 1 && tokens[0] === appOrigin) {
            frameAncestorsOk = true;
          }
        }
      }
      if (!frameAncestorsOk) {
        failures.push('vault /keys.html frame-ancestors is not the app origin');
      }
    }
  } catch {
    failures.push(`${keysUrl} could not be fetched`);
  }

  return failures;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let appOrigin, vaultOrigin;
  const args = process.argv.slice(2);
  const hasLocal = args.includes('--local');
  const appIdx = args.indexOf('--app');
  const vaultIdx = args.indexOf('--vault');

  if (hasLocal) {
    appOrigin = 'http://localhost:4173';
    vaultOrigin = 'http://localhost:4174';
  } else if (appIdx !== -1 && vaultIdx !== -1 && args[appIdx + 1] && args[vaultIdx + 1]) {
    appOrigin = args[appIdx + 1].replace(/\/$/, '');
    vaultOrigin = args[vaultIdx + 1].replace(/\/$/, '');
  } else {
    console.error('Usage: check-deploy [--local | --app <origin> --vault <origin>]');
    process.exitCode = 2;
    process.exit();
  }

  const failures = await checkDeploy({ appOrigin, vaultOrigin });
  for (const msg of failures) {
    console.log(msg);
  }
  if (failures.length > 0) {
    process.exitCode = 1;
  } else {
    console.log('deploy checks passed');
    process.exitCode = 0;
  }
}
