import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { REQUIRED_VARS } from '../contract/env.ts';
import { CONTRACT_VARS, preflight } from './contract-preflight.mjs';

// F-13, R263: the contract workflow never looks green when the contract tests did not run.
const SCRIPT = fileURLToPath(new URL('./contract-preflight.mjs', import.meta.url));
const WORKFLOW = readFileSync(fileURLToPath(new URL('../.github/workflows/contract.yml', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const SECRET = 'ghp_THIS_VALUE_MUST_NEVER_BE_PRINTED';
const allSet = () => Object.fromEntries(CONTRACT_VARS.map((name) => [name, name === 'RMD_TEST_ORG' ? 'reviewmd-test-org' : SECRET]));

describe('contract preflight (F-13)', () => {
  test('it checks exactly the settings the contract suite reads', () => {
    expect(CONTRACT_VARS).toEqual([...REQUIRED_VARS]);
  });

  test('with everything set, the tests run', () => {
    for (const event of ['schedule', 'workflow_dispatch', 'push', 'pull_request']) {
      expect(preflight({ ...allSet(), GITHUB_EVENT_NAME: event })).toMatchObject({ run: true, exitCode: 0, summary: null });
    }
  });

  test.each(['schedule', 'workflow_dispatch', '', 'release'])('missing settings fail a %j run, naming them and never a value', (event) => {
    const env = { ...allSet(), RMD_TEST_ORG: '', RMD_TEST_APP_USER_TOKEN_MACHINE: '  ', GITHUB_EVENT_NAME: event };
    const result = preflight(env);
    expect(result).toMatchObject({ run: false, exitCode: 1 });
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatch(/^::error title=Contract tests did not run::The contract tests did not run: settings are missing\. Missing: RMD_TEST_ORG \(a repository variable\), RMD_TEST_APP_USER_TOKEN_MACHINE \(a repository secret\)\./);
    expect(result.summary).toContain('## Contract tests did not run');
    expect(result.summary).toContain('- `RMD_TEST_ORG`\n- `RMD_TEST_APP_USER_TOKEN_MACHINE`\n');
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain('reviewmd-test-org');
  });

  test.each(['push', 'pull_request'])('missing settings on a %s pass, with a warning and a summary saying nothing ran', (event) => {
    const result = preflight({ GITHUB_EVENT_NAME: event });
    expect(result).toMatchObject({ run: false, exitCode: 0 });
    expect(result.lines).toEqual([expect.stringMatching(/^::warning title=Contract tests did not run::The contract tests did not run: nothing is set up\. Missing: RMD_TEST_ORG .*Nothing was checked against GitHub\./)]);
    expect(result.summary).toContain('Nothing was checked against GitHub.');
    for (const name of CONTRACT_VARS) expect(result.summary).toContain(`- \`${name}\``);
  });

  describe('as the workflow runs it', () => {
    let dir;
    afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });
    const runScript = (extra) => {
      dir = mkdtempSync(join(tmpdir(), 'rmd-preflight-'));
      const output = join(dir, 'output');
      const summary = join(dir, 'summary');
      writeFileSync(output, '');
      writeFileSync(summary, '');
      // Only what the step gets: no RMD_TEST_* from this machine leaks in.
      const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...extra };
      let status = 0;
      let stdout;
      try {
        stdout = execFileSync(process.execPath, [SCRIPT], { env, encoding: 'utf8' });
      } catch (e) {
        status = e.status;
        stdout = e.stdout;
      }
      return { status, stdout, output: readFileSync(output, 'utf8'), summary: readFileSync(summary, 'utf8') };
    };

    test('a pull request with no secrets: exit 0, run=false, a warning and the summary', () => {
      const r = runScript({ GITHUB_EVENT_NAME: 'pull_request' });
      expect(r.status).toBe(0);
      expect(r.output).toBe('run=false\n');
      expect(r.stdout).toMatch(/^::warning title=Contract tests did not run::/);
      expect(r.summary).toContain('## Contract tests did not run');
    });

    test('a scheduled run with no secrets: the step fails', () => {
      const r = runScript({ GITHUB_EVENT_NAME: 'schedule' });
      expect(r.status).toBe(1);
      expect(r.output).toBe('run=false\n');
      expect(r.stdout).toMatch(/^::error title=Contract tests did not run::/);
    });

    test('everything set: run=true, no summary, and no value printed', () => {
      const r = runScript({ ...allSet(), GITHUB_EVENT_NAME: 'workflow_dispatch' });
      expect(r.status).toBe(0);
      expect(r.output).toBe('run=true\n');
      expect(r.summary).toBe('');
      expect(r.stdout).not.toContain(SECRET);
    });
  });
});

describe('contract.yml (F-13, R263)', () => {
  test('it runs by hand, weekly, and on pushes and pull requests to main', () => {
    expect(WORKFLOW).toMatch(/\non:\n {2}workflow_dispatch:\n {2}schedule:\n {4}- cron: '[^']+'\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n {4}branches: \[main\]\n/);
  });

  test('the preflight runs first, and the tests run only when it says so', () => {
    const preflightAt = WORKFLOW.indexOf('id: preflight');
    const testsAt = WORKFLOW.indexOf('run: npm run test:contract');
    expect(preflightAt).toBeGreaterThan(0);
    expect(WORKFLOW.slice(preflightAt)).toMatch(/^id: preflight\n {8}run: node scripts\/contract-preflight\.mjs\n/);
    expect(testsAt).toBeGreaterThan(preflightAt);
    expect(WORKFLOW.slice(0, testsAt)).toMatch(/- if: steps\.preflight\.outputs\.run == 'true'\n {8}$/);
    // Every secret the tests read reaches the preflight too, so it checks what the tests would get.
    for (const name of CONTRACT_VARS.filter((n) => n !== 'RMD_TEST_ORG')) {
      expect(WORKFLOW.split(`${name}: \${{ secrets.${name} }}`)).toHaveLength(3);
    }
    expect(WORKFLOW.split('RMD_TEST_ORG: ${{ vars.RMD_TEST_ORG }}')).toHaveLength(3);
  });

  test('read-only token, one run at a time, a time limit, and actions pinned by commit', () => {
    expect(WORKFLOW).toContain('\npermissions:\n  contents: read\n');
    expect(WORKFLOW).toMatch(/\nconcurrency:\n {2}group: contract-tests\n {2}cancel-in-progress: false\n/);
    expect(WORKFLOW).toMatch(/\n {4}timeout-minutes: \d+\n/);
    const uses = [...WORKFLOW.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) expect(ref).toMatch(/@[0-9a-f]{40}$/);
  });
});
