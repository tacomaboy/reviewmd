import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderHeaders } from './write-headers.mjs';

/**
 * Public suffixes of more than one label that people deploy to. Each one is a boundary between sites, so the
 * registrable domain under it is one label more (`<acct>.workers.dev`, `<name>.pages.dev`, `<user>.github.io`).
 * F-55: a short list instead of a Public Suffix List dependency; add to it when a platform is missing.
 */
const SHARED_SUFFIXES = [
  'workers.dev', 'pages.dev', 'r2.dev', 'trycloudflare.com', 'github.io', 'gitlab.io', 'netlify.app', 'vercel.app',
  'web.app', 'firebaseapp.com', 'appspot.com', 'herokuapp.com', 'azurewebsites.net', 'azurestaticapps.net',
  'cloudfront.net', 'amplifyapp.com', 'fly.dev', 'onrender.com', 'glitch.me', 'surge.sh', 'deno.dev', 'blogspot.com',
];
/** Second levels under a two-letter country code that act as a suffix (co.uk, com.au, co.jp, org.nz, ...). */
const COUNTRY_SECOND_LEVELS = new Set(['co', 'com', 'net', 'org', 'ac', 'gov', 'edu', 'ne', 'or', 'go', 'gen', 'ltd', 'plc', 'nhs', 'sch', 'mil', 'nom', 'biz', 'info']);

/**
 * Registrable domain (the "site") without a Public Suffix List dependency: the shared platforms above and a two-letter
 * country code under a common second level count as one suffix; for anything else the last two labels are used.
 */
export function registrableDomain(hostname) {
  const labels = hostname.toLowerCase().replace(/\.$/, '').split('.');
  let suffixLabels = 1;
  const shared = SHARED_SUFFIXES.find((suffix) => labels.length > suffix.split('.').length && labels.slice(-suffix.split('.').length).join('.') === suffix);
  if (shared) suffixLabels = shared.split('.').length;
  else if (labels.length >= 3 && labels.at(-1).length === 2 && COUNTRY_SECOND_LEVELS.has(labels.at(-2))) suffixLabels = 2;
  return labels.slice(-(suffixLabels + 1)).join('.');
}

const isIpLiteral = (host) => host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host);

/** Same scheme, and the same registrable domain (ports ignored). IP literals must match exactly. */
function sameSite(a, b) {
  if (a.protocol !== b.protocol) return false;
  if (isIpLiteral(a.hostname) || isIpLiteral(b.hostname)) return a.hostname === b.hostname;
  return registrableDomain(a.hostname) === registrableDomain(b.hostname);
}

/** The headers each rule of a `_headers` file sets (lower-case names; `! Name` removals are not listed). */
function ruleHeaders(text) {
  const rules = new Map();
  for (const block of text.split(/\r?\n\r?\n/)) {
    const [path, ...lines] = block.trim().split(/\r?\n/).map((line) => line.trim());
    if (!path) continue;
    const headers = new Map();
    for (const line of lines) {
      const colon = line.indexOf(':');
      if (line.startsWith('!') || colon < 0) continue;
      headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
    }
    rules.set(path, headers);
  }
  return rules;
}

/**
 * F-54, F-55: the headers this version of Review-MD ships, rendered from the two templates for these two addresses
 * (the same ones the build used), so the deployed pages are compared with them whole.
 */
export function expectedHeaders(appOrigin, vaultOrigin) {
  const vars = { APP_ORIGIN: appOrigin, VAULT_ORIGIN: vaultOrigin };
  const render = (path) => ruleHeaders(renderHeaders(readFileSync(new URL(path, import.meta.url), 'utf8'), vars));
  const app = render('../public/_headers.template');
  const vault = render('../vault/public/_headers.template');
  return { app: app.get('/*'), sandbox: app.get('/sandbox/*'), gateway: vault.get('/*'), keys: vault.get('/keys.html') };
}

/**
 * One header value as a list of policies (a comma joins several), each a map of directive name to its sources.
 * A repeated directive keeps its first value, as browsers do.
 */
export function parsePolicies(value) {
  return value.split(',').map((policy) => {
    const directives = new Map();
    for (const part of policy.split(';')) {
      const [name, ...sources] = part.trim().split(/\s+/).filter(Boolean);
      if (name && !directives.has(name.toLowerCase())) directives.set(name.toLowerCase(), sources);
    }
    return directives;
  });
}

/** The directives whose sources differ (order and spacing aside), in the order they appear. */
function differingDirectives(actual, expected) {
  const key = (sources) => [...sources].sort().join(' ');
  const names = [...new Set([...expected.keys(), ...actual.keys()])];
  return names.filter((name) => !actual.has(name) || !expected.has(name) || key(actual.get(name)) !== key(expected.get(name)));
}

/**
 * Compares one CSP header with the expected policy. `named` maps a directive to its own message (said instead of
 * listing it); every other difference is listed in one message.
 */
function checkPolicy(failures, where, header, actualValue, expectedValue, { named = {}, alone = null } = {}) {
  if (!actualValue) {
    failures.push(`${where} has no ${header}`);
    return;
  }
  const policies = parsePolicies(actualValue);
  if (policies.length > 1) {
    failures.push(`${where} has more than one ${header}${alone ? ` (${alone})` : ''}`);
    return;
  }
  const differing = differingDirectives(policies[0], parsePolicies(expectedValue)[0]);
  for (const name of differing) if (named[name]) failures.push(named[name]);
  const rest = differing.filter((name) => !named[name]);
  if (rest.length > 0) failures.push(`${where} ${header} differs from this version's in ${rest.join(', ')}`);
}

const sameText = (a, b) => (a ?? '').replace(/\s+/g, ' ').trim() === (b ?? '').replace(/\s+/g, ' ').trim();

export async function checkDeploy({ appOrigin, vaultOrigin, fetch = globalThis.fetch }) {
  const failures = [];
  const appPaths = ['/#/x', '/some/deep/path'];
  const vaultPaths = ['/', '/index.html', '/sandbox/mermaid', '/sandbox/mermaid.html', '/assets/x.js'];

  // Normalize origins (strip trailing slash)
  appOrigin = appOrigin.replace(/\/$/, '');
  vaultOrigin = vaultOrigin.replace(/\/$/, '');
  const expected = expectedHeaders(appOrigin, vaultOrigin);

  // 0. The app and the vault must be the same site: browsers partition a cross-site iframe's storage and
  // BroadcastChannel, which would cut the gateway frame off from the keys page. Ports do not matter.
  try {
    if (!sameSite(new URL(appOrigin), new URL(vaultOrigin))) {
      failures.push('The app and the key vault must be on the same site (for example app.example.com and vault.example.com). Move one of them.');
    }
  } catch {
    failures.push('The app or vault address is not a valid web address');
  }

  // 1. Deep links carry the app's two policies exactly (F-55: parsed, never matched as text), the reporting endpoint,
  // and the Permissions-Policy, all naming this vault and this app.
  for (const path of appPaths) {
    const url = new URL(path, appOrigin).href;
    const where = `${appOrigin}${path}`;
    try {
      const response = await fetch(url, { redirect: 'manual' });
      checkPolicy(failures, where, 'Content-Security-Policy', response.headers.get('content-security-policy'), expected.app.get('content-security-policy'), {
        named: { 'frame-src': `${where} Content-Security-Policy frame-src does not name exactly the key vault ${vaultOrigin} (was the app built with another vault address?)` },
      });
      checkPolicy(failures, where, 'Content-Security-Policy-Report-Only', response.headers.get('content-security-policy-report-only'), expected.app.get('content-security-policy-report-only'));
      if (response.headers.get('reporting-endpoints') !== expected.app.get('reporting-endpoints')) {
        failures.push(`${where} has no Reporting-Endpoints entry for the app's CSP reports`);
      }
      if (!sameText(response.headers.get('permissions-policy'), expected.app.get('permissions-policy'))) {
        failures.push(`${where} Permissions-Policy is not this version's (passkeys must be allowed only for the page itself and ${vaultOrigin})`);
      }
    } catch {
      failures.push(`${url} could not be fetched`);
    }
  }

  // 2. F-55: the diagram sandbox is served under its own policy, with the app's two policies detached.
  const sandboxUrl = new URL('/sandbox/mermaid', appOrigin).href;
  try {
    const response = await fetch(sandboxUrl, { redirect: 'manual' });
    if (response.status !== 200) {
      failures.push(`${sandboxUrl} returned ${response.status} (expected 200)`);
    } else {
      const alone = "the app's own policy must not apply to the diagram sandbox";
      checkPolicy(failures, sandboxUrl, 'Content-Security-Policy', response.headers.get('content-security-policy'), expected.sandbox.get('content-security-policy'), { alone });
      if (response.headers.get('content-security-policy-report-only') !== null) {
        failures.push(`${sandboxUrl} has a Content-Security-Policy-Report-Only (${alone})`);
      }
    }
  } catch {
    failures.push(`${sandboxUrl} could not be fetched`);
  }

  // 3. The vault serves nothing but its two pages and their files.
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

  // 4. The vault's two pages: keys.html (the app opens it in its own window; nobody may frame it) and gateway.html
  // (the app frames it; nobody else may). Each must be served, under exactly this version's policy (F-54).
  for (const [page, policy, parentName] of [['/keys.html', expected.keys, "'none'"], ['/gateway.html', expected.gateway, 'the app origin']]) {
    const pageUrl = new URL(page, vaultOrigin).href;
    try {
      const response = await fetch(pageUrl, { redirect: 'manual' });
      if (response.status !== 200) {
        failures.push(`vault ${page} returned ${response.status} (expected 200)`);
        continue;
      }
      checkPolicy(failures, `vault ${page}`, 'Content-Security-Policy', response.headers.get('content-security-policy'), policy.get('content-security-policy'), {
        named: { 'frame-ancestors': `vault ${page} frame-ancestors is not ${parentName}` },
      });
    } catch {
      failures.push(`${pageUrl} could not be fetched`);
    }
  }

  return failures;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const appIdx = args.indexOf('--app');
  const vaultIdx = args.indexOf('--vault');
  if (appIdx === -1 || vaultIdx === -1 || !args[appIdx + 1] || !args[vaultIdx + 1]) {
    console.error('Usage: check-deploy --app <origin> --vault <origin>');
    process.exitCode = 2;
    process.exit();
  }
  const appOrigin = args[appIdx + 1].replace(/\/$/, '');
  const vaultOrigin = args[vaultIdx + 1].replace(/\/$/, '');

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
