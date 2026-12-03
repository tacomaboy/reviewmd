// S3, S4, S5 (spec §10): what each kind of token can do against each kind of repo.
// Each row asserts the HYPOTHESIS (the documented permission model). Observed behaviour goes in docs/spikes.
import { Buffer } from 'node:buffer';
import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { MACHINE_ANY, ORG, OWNER_ANY, TOKENS, skipReason, type TokenKey } from './env';
import {
  branchHead, commitOnBranch, discardPendingReviews, makeExecutor, onCleanup, ownerLogin, rand, rest, runCleanups,
  seedThread, throwawayPr, trackReviewer,
} from './harness';

type Caps = { resolve: boolean; addThread: boolean; commit: boolean; assignable: boolean };
type Row = { name: string; token: TokenKey; repo: 'rmd-own' | 'rmd-org' | 'rmd-collab' | 'rmd-public'; app?: boolean; expect: Caps };

const ALL: Caps = { resolve: true, addThread: true, commit: true, assignable: true };
// A public repo the account has no role in: it can review, but not resolve, push, or list assignable users.
const PUBLIC_NON_MEMBER: Caps = { resolve: false, addThread: true, commit: false, assignable: false };

const MATRIX: Row[] = [
  { name: 'owner fine-grained on own repo', token: 'ownerFg', repo: 'rmd-own', expect: ALL },
  { name: 'owner classic on own repo', token: 'ownerClassic', repo: 'rmd-own', expect: ALL },
  { name: 'owner fine-grained on org repo', token: 'ownerFg', repo: 'rmd-org', expect: ALL },
  { name: 'owner classic on org repo', token: 'ownerClassic', repo: 'rmd-org', expect: ALL },
  { name: 'owner app user token on org repo', token: 'appOwner', repo: 'rmd-org', app: true, expect: ALL },
  { name: 'machine fine-grained as outside collaborator', token: 'machineFg', repo: 'rmd-collab', expect: ALL },
  { name: 'machine classic as outside collaborator', token: 'machineClassic', repo: 'rmd-collab', expect: ALL },
  { name: 'machine app user token as outside collaborator', token: 'appMachine', repo: 'rmd-collab', app: true, expect: ALL },
  { name: 'machine fine-grained on public non-member repo', token: 'machineFg', repo: 'rmd-public', expect: PUBLIC_NON_MEMBER },
  { name: 'machine classic on public non-member repo', token: 'machineClassic', repo: 'rmd-public', expect: PUBLIC_NON_MEMBER },
  { name: 'machine app user token on public non-member repo', token: 'appMachine', repo: 'rmd-public', app: true, expect: PUBLIC_NON_MEMBER },
];

const needsOwner = (...keys: TokenKey[]) => skipReason(...keys) ?? (OWNER_ANY ? null : 'no owner token to set the PR up');

afterEach(discardPendingReviews);
afterAll(runCleanups);

describe('S3 token capabilities', () => {
  for (const row of MATRIX) {
    const reason = needsOwner(row.token);
    test.skipIf(reason !== null)(`S3 ${row.name} can resolveReviewThread / addPullRequestReviewThread / createCommitOnBranch / read assignableUsers${reason ? ` (skipped: ${reason})` : ''}`, async () => {
      const owner = row.repo === 'rmd-own' ? await ownerLogin() : ORG!;
      const t = await throwawayPr(owner, row.repo);
      const { threadId } = await seedThread(makeExecutor(OWNER_ANY!), t.pr);

      const token = TOKENS[row.token]!;
      const ex = makeExecutor(token, row.app ?? false);
      trackReviewer(ex, t.pr);
      const caps: Caps = { resolve: false, addThread: false, commit: false, assignable: false };

      caps.resolve = (await ex.call({ op: 'resolveThread', pr: t.pr, vars: { threadId } })).ok;

      const info = await ex.call({ op: 'getPullRequest', pr: t.pr, vars: {} });
      if (info.ok) {
        const review = await ex.call({ op: 'createPendingReview', pr: t.pr, vars: { commitOid: info.data.headOid } });
        if (review.ok) {
          const added = await ex.call({ op: 'addDraftThread', pr: t.pr, vars: { reviewId: review.data.reviewId, path: 'docs/spec.md', body: 'S3 probe', subjectType: 'LINE', line: 3 } });
          caps.addThread = added.ok;
        }
      }

      const head = await branchHead(OWNER_ANY!, t.repoPath, t.branch);
      const commit = await commitOnBranch(token, `${owner}/${row.repo}`, t.branch, head, { path: `docs/spike-${rand()}.bin`, base64: Buffer.from('s3').toString('base64') });
      caps.commit = commit.ok;

      caps.assignable = (await ex.call({ op: 'searchMentionable', pr: t.pr, vars: { query: 'a' } })).ok;

      expect(caps).toEqual(row.expect);
    });
  }
});

describe('S4 fine-grained token reads another owner\'s public PR', () => {
  const reason = needsOwner('machineFg');
  test.skipIf(reason !== null)(`S4 fine-grained token for owner A reads reviewThreads of owner B public PR via GraphQL${reason ? ` (skipped: ${reason})` : ''}`, async () => {
    // The machine token's resource owner is the machine account; the PR lives in the test org's public repo.
    const t = await throwawayPr(ORG!, 'rmd-public');
    await seedThread(makeExecutor(OWNER_ANY!), t.pr);
    const threads = await makeExecutor(TOKENS.machineFg!).call({ op: 'listThreads', pr: t.pr, vars: { after: null } });
    expect(threads.ok).toBe(true);
    if (threads.ok) expect(threads.data.threads.length).toBeGreaterThan(0);
  });
});

describe('S5 commit to a fork PR branch with maintainer edits', () => {
  const rows: { name: string; token: TokenKey }[] = [
    { name: 'owner fine-grained', token: 'ownerFg' },
    { name: 'owner classic', token: 'ownerClassic' },
    { name: 'owner app user token', token: 'appOwner' },
  ];
  for (const row of rows) {
    const reason = skipReason(row.token) ?? (MACHINE_ANY ? null : 'no machine token to open the fork PR') ?? null;
    test.skipIf(reason !== null)(`S5 ${row.name} can createCommitOnBranch on fork head with maintainer edits${reason ? ` (skipped: ${reason})` : ''}`, async () => {
      const machineToken = MACHINE_ANY!;
      const me = (await rest(machineToken, 'GET', '/user')).data.login as string;
      const forkPath = `/repos/${me}/rmd-public`;
      const fork = await rest(machineToken, 'GET', forkPath);
      if (fork.status !== 200 || String(fork.data.parent?.full_name).toLowerCase() !== `${ORG}/rmd-public`.toLowerCase()) {
        throw new Error(`${me}/rmd-public is not a fork of ${ORG}/rmd-public. Run scripts/seed-test-org.mjs --machine ${me} first.`);
      }
      const base = String(fork.data.default_branch);
      const baseSha = (await rest(machineToken, 'GET', `${forkPath}/git/ref/heads/${base}`)).data.object.sha as string;
      const branch = `rmd-spike-${rand()}`;
      expect((await rest(machineToken, 'POST', `${forkPath}/git/refs`, { ref: `refs/heads/${branch}`, sha: baseSha })).status).toBe(201);
      onCleanup(async () => { await rest(machineToken, 'DELETE', `${forkPath}/git/refs/heads/${branch}`); });
      const put = await rest(machineToken, 'PUT', `${forkPath}/contents/docs/spike-${rand()}.md`, { message: 'spike', content: Buffer.from('spike\n').toString('base64'), branch });
      expect(put.status).toBe(201);
      const pr = await rest(machineToken, 'POST', `/repos/${ORG}/rmd-public/pulls`, {
        title: `spike ${branch}`, head: `${me}:${branch}`, base, maintainer_can_modify: true, body: 'Throwaway fork PR from the ReviewMD contract tests. Closed automatically.',
      });
      expect(pr.status).toBe(201);
      onCleanup(async () => { await rest(machineToken, 'PATCH', `/repos/${ORG}/rmd-public/pulls/${pr.data.number}`, { state: 'closed' }); });

      const head = await branchHead(machineToken, forkPath, branch);
      const commit = await commitOnBranch(TOKENS[row.token]!, `${me}/rmd-public`, branch, head, { path: `docs/maintainer-${rand()}.md`, base64: Buffer.from('edit\n').toString('base64') });
      expect(commit).toMatchObject({ ok: true });
    });
  }
});

