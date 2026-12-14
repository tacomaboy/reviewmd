// F-13, R263: the contract workflow must never look green when the contract tests did not run. Run by
// .github/workflows/contract.yml before the tests: it checks that the test org and every key are set (names only; a value
// is never read beyond "is it there", and never printed), then
//   - all set: says so, and tells the workflow to run the tests (`run=true`);
//   - something missing on a scheduled or hand-started run: fails, naming what is missing;
//   - something missing on a push or a pull request (a fork's pull request never gets the secrets): passes, with a
//     warning and a job summary that say the contract tests did not run.
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Must match REQUIRED_VARS in contract/env.ts (scripts/contract-preflight.test.mjs checks). */
export const CONTRACT_VARS = [
  'RMD_TEST_ORG', 'RMD_TEST_OWNER_FG_TOKEN', 'RMD_TEST_OWNER_CLASSIC_TOKEN', 'RMD_TEST_MACHINE_FG_TOKEN',
  'RMD_TEST_MACHINE_CLASSIC_TOKEN', 'RMD_TEST_APP_USER_TOKEN_OWNER', 'RMD_TEST_APP_USER_TOKEN_MACHINE',
];

/** Events where a missing setting only warns. Any other event (schedule, workflow_dispatch, none) fails. */
const WARN_ONLY = new Set(['push', 'pull_request']);

/**
 * What the workflow should do. `lines` go to the log (GitHub reads `::warning` and `::error` lines as annotations),
 * `summary` to the job summary, `run` to the step output, `exitCode` is the step's result.
 */
export function preflight(env) {
  const missing = CONTRACT_VARS.filter((name) => !(env[name] ?? '').trim());
  const event = env.GITHUB_EVENT_NAME ?? '';
  if (missing.length === 0) {
    return { run: true, exitCode: 0, lines: ['The test org and all six keys are set; the contract tests will run.'], summary: null };
  }
  const where = missing.map((name) => (name === 'RMD_TEST_ORG' ? `${name} (a repository variable)` : `${name} (a repository secret)`)).join(', ');
  const message = `The contract tests did not run: ${missing.length === CONTRACT_VARS.length ? 'nothing is set up' : 'settings are missing'}. Missing: ${where}. Nothing was checked against GitHub. See contract/README.md.`;
  const summary = [
    '## Contract tests did not run',
    '',
    'Nothing was checked against GitHub. The contract tests need a GitHub test org and six keys; these are missing:',
    '',
    ...missing.map((name) => `- \`${name}\``),
    '',
    'Set them up as described in `contract/README.md`.',
    '',
  ].join('\n');
  if (WARN_ONLY.has(event)) {
    return { run: false, exitCode: 0, lines: [`::warning title=Contract tests did not run::${message}`], summary };
  }
  return { run: false, exitCode: 1, lines: [`::error title=Contract tests did not run::${message}`], summary };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = preflight(process.env);
  for (const line of result.lines) console.log(line);
  if (result.summary && process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, result.summary);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `run=${result.run}\n`);
  process.exitCode = result.exitCode;
}
