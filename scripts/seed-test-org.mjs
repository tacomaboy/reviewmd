// Seeds the contract-test org with the fixture matrix (spec §10). Safe to re-run: it reuses what already exists.
//   node scripts/seed-test-org.mjs --org <org> [--owner-user <login>] [--machine <login>]
// Tokens come from the environment, never the command line, and are never printed:
//   RMD_TEST_OWNER_CLASSIC_TOKEN or RMD_TEST_OWNER_FG_TOKEN  (the org owner; the classic key is used first)
//   RMD_TEST_MACHINE_FG_TOKEN or RMD_TEST_MACHINE_CLASSIC_TOKEN  (only needed for the collaborator and fork rows)
import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { USER_AGENT } from './user-agent.mjs';

export const FIXTURE_BRANCH = 'rmd-fixture';
export const FORK_BRANCH = 'rmd-fixture-fork';
const USAGE = 'Usage: node scripts/seed-test-org.mjs --org <org> [--owner-user <login>] [--machine <login>]';

export function parseArgs(argv) {
  const out = { org: null, ownerUser: null, machine: null };
  const flags = { '--org': 'org', '--owner-user': 'ownerUser', '--machine': 'machine' };
  for (let i = 0; i < argv.length; i++) {
    const key = flags[argv[i]];
    if (!key) throw new Error(`Unknown argument ${argv[i]}.\n${USAGE}`);
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`${argv[i - 1]} needs a value.\n${USAGE}`);
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(value)) throw new Error(`"${value}" is not a valid GitHub name.`);
    out[key] = value;
  }
  if (!out.org) throw new Error(`--org is required.\n${USAGE}`);
  return out;
}

const join = (lines, eol) => lines.join(eol) + eol;

/** docs/guide.md is committed with CRLF line endings. */
export function guideContent(changed = false) {
  return join([
    '# Guide',
    '',
    changed ? 'This guide explains how to review a document, step by step.' : 'This guide explains how to review a document.',
    '',
    '## Steps',
    '',
    '1. Open the pull request.',
    changed ? '2. Read every changed line.' : '2. Read the changes.',
    '3. Leave comments.',
    '',
    '## Notes',
    '',
    changed ? 'Keep comments short and kind.' : 'Keep comments short.',
  ], '\r\n');
}

/** docs/spec.md uses LF, one-line paragraphs, and a fenced code block. */
export function specContent(changed = false) {
  return join([
    '# Spec',
    '',
    changed
      ? 'The first paragraph states the goal of the project in one long line, and now also says who it is for.'
      : 'The first paragraph states the goal of the project in one long line.',
    '',
    changed
      ? 'The second paragraph lists the constraints, including the new size limit, all on one line.'
      : 'The second paragraph lists the constraints all on one line.',
    '',
    '```js',
    'const answer = 42;',
    '```',
    '',
    'The third paragraph closes the document.',
  ], '\n');
}

export const toBase64 = (text) => Buffer.from(text, 'utf8').toString('base64');

/** The repos to create. `own` lives under the owner's personal account, the rest under the org. */
export function fixtureRepos(org, ownerUser) {
  return [
    { owner: ownerUser, name: 'rmd-own', visibility: 'private', personal: true },
    { owner: org, name: 'rmd-org', visibility: 'private', personal: false },
    { owner: org, name: 'rmd-collab', visibility: 'private', personal: false, collaborator: true },
    { owner: org, name: 'rmd-public', visibility: 'public', personal: false, fork: true },
  ];
}

/** The owner key the seed uses: classic first (same order as the contract suite), fine-grained as the fallback. */
export function pickOwnerToken(env) {
  return env.RMD_TEST_OWNER_CLASSIC_TOKEN || env.RMD_TEST_OWNER_FG_TOKEN || null;
}

/**
 * Throws unless a write to `path` stays inside the test org (including creating repos there with POST /orgs/<org>/repos),
 * the owner's own `rmd-own`, or the machine's fork of `<org>/rmd-public` (only once `policy.forkOk()` says its parent
 * was checked). Reads are never blocked.
 */
export function assertWriteAllowed(method, path, { org, login, machine, forkOk }) {
  if (method === 'GET') return;
  if (path === '/user/repos' || path.startsWith('/user/repository_invitations/')) return;
  const m = /^\/repos\/([^/]+)\/([^/?]+)/.exec(path);
  const owner = m ? decodeURIComponent(m[1]).toLowerCase() : '';
  const repo = m ? decodeURIComponent(m[2]) : '';
  const same = (a, b) => !!b && a === b.toLowerCase();
  const orgRepos = /^\/orgs\/([^/]+)\/repos$/.exec(path);
  if (method === 'POST' && orgRepos && same(decodeURIComponent(orgRepos[1]).toLowerCase(), org)) return;
  if (m &&(same(owner, org) || (repo === 'rmd-own' && same(owner, login)) || (repo === 'rmd-public' && same(owner, machine) && forkOk()))) return;
  throw new Error(`The seed script will not write to ${m ? `${m[1]}/${m[2]}` : path}.`);
}

// ---------- GitHub REST ----------

function client(token, policy) {
  return async function call(method, path, body) {
    if (policy) assertWriteAllowed(method, path, policy);
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      redirect: 'manual',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2026-03-10',
        'User-Agent': USER_AGENT,
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    return { status: res.status, data, permissions: res.headers.get('x-accepted-github-permissions') };
  };
}

const must = (r, what) => {
  if (r.status < 200 || r.status >= 300) {
    const hint = r.status === 403 ? ` The key probably lacks this permission: ${r.permissions || 'not reported by GitHub (check Administration, Contents and Pull requests write access)'}.` : '';
    throw new Error(`${what} failed (HTTP ${r.status}${r.data?.message ? `: ${r.data.message}` : ''}).${hint}`);
  }
  return r.data;
};
const enc = encodeURIComponent;

async function ensureRepo(api, spec, log) {
  const path = `/repos/${enc(spec.owner)}/${enc(spec.name)}`;
  const existing = await api('GET', path);
  if (existing.status === 200) {
    log(`  repo ${spec.owner}/${spec.name}: already there`);
    return existing.data.default_branch;
  }
  if (existing.status !== 404) must(existing, `Looking up ${spec.owner}/${spec.name}`);
  const body = { name: spec.name, private: spec.visibility === 'private', auto_init: true, description: 'Review-MD contract-test fixture' };
  const made = must(await api('POST', spec.personal ? '/user/repos' : `/orgs/${enc(spec.owner)}/repos`, body), `Creating ${spec.owner}/${spec.name}`);
  log(`  repo ${spec.owner}/${spec.name}: created (${spec.visibility})`);
  return made.default_branch;
}

/** Writes `content` to `file` on `branch` unless it already holds exactly that. Returns true when it wrote. */
async function putFile(api, repoPath, branch, file, content, message) {
  const cur = await api('GET', `${repoPath}/contents/${file}?ref=${enc(branch)}`);
  if (cur.status === 200 && Buffer.from(cur.data.content ?? '', 'base64').toString('utf8') === content) return false;
  if (cur.status !== 200 && cur.status !== 404) must(cur, `Reading ${file}`);
  must(await api('PUT', `${repoPath}/contents/${file}`, {
    message, content: toBase64(content), branch, ...(cur.status === 200 ? { sha: cur.data.sha } : {}),
  }), `Writing ${file}`);
  return true;
}

async function ensureBranch(api, repoPath, branch, fromBranch) {
  const ref = await api('GET', `${repoPath}/git/ref/heads/${enc(branch)}`);
  if (ref.status === 200) return false;
  const base = must(await api('GET', `${repoPath}/git/ref/heads/${enc(fromBranch)}`), `Reading ${fromBranch}`);
  must(await api('POST', `${repoPath}/git/refs`, { ref: `refs/heads/${branch}`, sha: base.object.sha }), `Creating branch ${branch}`);
  return true;
}

/** Puts base files on the default branch, the changed files on `branch`, and returns the open PR number (creating it if needed). */
async function ensureFixturePr(api, { repoPath, base, branch, headSpec, prApi, log, label, maintainerEdits }) {
  await putFile(api, repoPath, base, 'docs/guide.md', guideContent(false), 'Add guide');
  await putFile(api, repoPath, base, 'docs/spec.md', specContent(false), 'Add spec');
  await ensureBranch(api, repoPath, branch, base);
  await putFile(api, repoPath, branch, 'docs/guide.md', guideContent(true), 'Change some guide lines');
  await putFile(api, repoPath, branch, 'docs/spec.md', specContent(true), 'Change some spec lines');
  const open = must(await prApi('GET', `${headSpec.prPath}/pulls?state=open&head=${enc(headSpec.head)}`), `Listing PRs for ${label}`);
  if (open.length > 0) {
    log(`  PR ${label}: #${open[0].number} already open`);
    return open[0].number;
  }
  const pr = must(await prApi('POST', `${headSpec.prPath}/pulls`, {
    title: 'Fixture: change some lines', head: headSpec.head, base, body: 'Fixture PR for the Review-MD contract tests. Do not merge.',
    ...(maintainerEdits ? { maintainer_can_modify: true } : {}),
  }), `Opening the PR for ${label}`);
  log(`  PR ${label}: #${pr.number} opened`);
  return pr.number;
}

async function waitFor(fn, tries = 20, ms = 3000) {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, ms));
  }
  return null;
}

export async function seed({ org, ownerUser, machine, ownerToken, machineToken, log = console.log }) {
  let forkVerified = false;
  const policy = { org, login: null, machine, forkOk: () => forkVerified };
  const owner = client(ownerToken, policy);
  const machineApi = machineToken ? client(machineToken, policy) : null;
  const login = must(await owner('GET', '/user'), 'Reading the owner account').login;
  if (ownerUser && ownerUser.toLowerCase() !== String(login).toLowerCase()) {
    throw new Error(`--owner-user ${ownerUser} does not match the owner key's own account (${login}). Use --owner-user ${login} or leave it out.`);
  }
  policy.login = login;
  const made = [];
  for (const spec of fixtureRepos(org, login)) {
    log(`${spec.owner}/${spec.name}`);
    const base = await ensureRepo(owner, spec, log);
    const repoPath = `/repos/${enc(spec.owner)}/${enc(spec.name)}`;
    const n = await ensureFixturePr(owner, {
      repoPath, base, branch: FIXTURE_BRANCH, label: `${spec.name}`,
      headSpec: { prPath: repoPath, head: `${spec.owner}:${FIXTURE_BRANCH}` }, prApi: owner, log,
    });
    made.push(`${spec.owner}/${spec.name}#${n}`);

    if (spec.collaborator) {
      if (!machine || !machineApi) { log('  collaborator row skipped: needs --machine and a machine token'); continue; }
      must(await owner('PUT', `${repoPath}/collaborators/${enc(machine)}`, { permission: 'push' }), 'Inviting the machine account');
      const invites = await machineApi('GET', '/user/repository_invitations');
      for (const inv of invites.status === 200 ? invites.data : []) {
        if (inv.repository?.full_name?.toLowerCase() === `${spec.owner}/${spec.name}`.toLowerCase()) {
          must(await machineApi('PATCH', `/user/repository_invitations/${inv.id}`), 'Accepting the invitation');
        }
      }
      log(`  ${machine} is an outside collaborator with write access`);
    }

    if (spec.fork) {
      if (!machine || !machineApi) { log('  fork row skipped: needs --machine and a machine token (forking happens as that account)'); continue; }
      const forkPath = `/repos/${enc(machine)}/${enc(spec.name)}`;
      if ((await machineApi('GET', forkPath)).status !== 200) {
        must(await machineApi('POST', `${repoPath}/forks`, { default_branch_only: true }), 'Forking');
        log(`  fork ${machine}/${spec.name}: created`);
      } else log(`  fork ${machine}/${spec.name}: already there`);
      const fork = await waitFor(async () => {
        const r = await machineApi('GET', forkPath);
        return r.status === 200 ? r.data : null;
      });
      if (!fork) throw new Error('The fork did not appear in time. Run the script again in a minute.');
      // The fork branch edits the fork's own copy of the files, then the PR goes to the upstream repo.
      if (String(fork.parent?.full_name).toLowerCase() !== `${spec.owner}/${spec.name}`.toLowerCase()) {
        throw new Error(`${machine}/${spec.name} is not a fork of ${spec.owner}/${spec.name}, so the script will not write to it.`);
      }
      forkVerified = true;
      await ensureBranch(machineApi, forkPath, FORK_BRANCH, fork.default_branch);
      await putFile(machineApi, forkPath, FORK_BRANCH, 'docs/guide.md', guideContent(true), 'Change some guide lines');
      await putFile(machineApi, forkPath, FORK_BRANCH, 'docs/spec.md', specContent(true), 'Change some spec lines');
      const open = must(await machineApi('GET', `${repoPath}/pulls?state=open&head=${enc(`${machine}:${FORK_BRANCH}`)}`), 'Listing fork PRs');
      let num = open[0]?.number;
      if (num) log(`  fork PR: #${num} already open`);
      else {
        num = must(await machineApi('POST', `${repoPath}/pulls`, {
          title: 'Fixture: edit from a fork', head: `${machine}:${FORK_BRANCH}`, base, maintainer_can_modify: true,
          body: 'Fork fixture PR for the Review-MD contract tests. Do not merge.',
        }), 'Opening the fork PR').number;
        log(`  fork PR: #${num} opened with "allow edits from maintainers"`);
      }
      made.push(`${spec.owner}/${spec.name}#${num} (fork of ${machine})`);
    }
  }
  return made;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = process.env;
  const ownerToken = pickOwnerToken(env);
  if (!ownerToken) throw new Error('Set RMD_TEST_OWNER_CLASSIC_TOKEN or RMD_TEST_OWNER_FG_TOKEN (the org owner\'s key) first.');
  const machineToken = env.RMD_TEST_MACHINE_CLASSIC_TOKEN || env.RMD_TEST_MACHINE_FG_TOKEN || null;
  const made = await seed({ ...args, ownerToken, machineToken });
  console.log(`\nFixtures ready:\n${made.map((m) => `  ${m}`).join('\n')}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  });
}
