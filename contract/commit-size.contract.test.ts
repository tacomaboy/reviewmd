// S7 (spec §10): how large a file createCommitOnBranch accepts. The image cap is set from this.
// Hypothesis: it accepts everything up to 8 MiB (the largest size probed).
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, test } from 'vitest';
import { HAS_ORG, ORG, OWNER_ANY } from './env';
import { retryCommit } from './guards';
import { branchHead, commitOnBranch, rand, runCleanups, throwawayPr } from './harness';

const KIB = 1024;
const MIN = 64 * KIB;
const MAX = 8 * KIB * KIB;

describe.skipIf(!HAS_ORG)('commit size (S7)', () => {
  afterAll(runCleanups);

  test('S7 createCommitOnBranch accepts image of N bytes', async () => {
    const t = await throwawayPr(ORG!, 'rmd-org');
    const path = `docs/spike-${rand()}.bin`;
    let head = await branchHead(OWNER_ANY!, t.repoPath, t.branch);
    const attempt = async (bytes: number): Promise<boolean> => {
      // Rate limits and 5xx errors are waited out (bounded) or abort the run; only a real refusal counts as "refused".
      const r = await retryCommit(
        () => commitOnBranch(OWNER_ANY!, `${t.pr.owner}/${t.pr.repo}`, t.branch, head, { path, base64: randomBytes(bytes).toString('base64') }),
        (ms) => new Promise((res) => setTimeout(res, ms)),
      );
      if (r.ok) head = r.oid;
      else console.log(`S7 ${bytes} bytes refused: ${r.error}`);
      return r.ok;
    };
    // Binary search over [64 KiB, 8 MiB] to a 64 KiB resolution. The largest accepted size is the finding.
    let max: number;
    if (await attempt(MAX)) max = MAX;
    else {
      let lo = 0;
      let hi = MAX;
      if (await attempt(MIN)) lo = MIN;
      while (lo > 0 && hi - lo > MIN) {
        const mid = Math.floor((lo + hi) / 2 / KIB) * KIB;
        if (await attempt(mid)) lo = mid; else hi = mid;
      }
      max = lo;
    }
    console.log(`S7 largest accepted file: ${max} bytes (${(max / KIB / KIB).toFixed(2)} MiB)`);
    expect(max).toBe(MAX);
  }, 600_000);
});
