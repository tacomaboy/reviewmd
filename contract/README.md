# Contract tests

These tests run Review-MD's real gateway operations (`createExecutor` from `shared/gateway/execute.ts`) against a throwaway GitHub org with real keys, and record what GitHub actually does (spikes S1 to S7). `npm test` does not include them. `.github/workflows/contract.yml` runs them when started by hand, every Monday, and on pushes and pull requests to `main`.

```bash
npm run test:contract
```

Any test whose keys are missing is skipped with the reason, never failed. With nothing set, the run prints one line saying what to set and exits 0.

In GitHub Actions a check runs first (`scripts/contract-preflight.mjs`) and names any setting below that is missing (all but the optional `RMD_TEST_OWNER_USER`), never its value. A run started by hand or by the schedule then fails, so a missing secret cannot pass as green. A push or pull request run passes with a warning and a note in the run summary, so a fork without the secrets is not blocked. Either way nothing is checked against GitHub until all of them are there.

The mock GitHub the browser tests use (`test/mock-github/handlers.ts`) refuses what GitHub refuses: a line comment off the diff, approving or requesting changes on your own pull request, and requesting changes with no summary. Its wording is a best guess until a live run confirms it; `review-mechanics.contract.test.ts` checks the first one, which is the one the app's handling depends on.

## What to set

| Variable | What it is |
|---|---|
| `RMD_TEST_ORG` | The test org, e.g. `reviewmd-test-<you>` |
| `RMD_TEST_OWNER_FG_TOKEN` / `RMD_TEST_OWNER_CLASSIC_TOKEN` | Your own fine-grained key (owner = the org) and classic key (`repo` scope) |
| `RMD_TEST_MACHINE_FG_TOKEN` / `RMD_TEST_MACHINE_CLASSIC_TOKEN` | The same two kinds for the machine account |
| `RMD_TEST_APP_USER_TOKEN_OWNER` / `RMD_TEST_APP_USER_TOKEN_MACHINE` | GitHub App user tokens for each account (see below) |
| `RMD_TEST_OWNER_USER` | Optional: your personal login, if you do not want it read from the key |

In GitHub Actions these are repository secrets (and `RMD_TEST_ORG` a repository variable). Locally, export them in your shell. Never put them in a file in this repo.

## One-time setup

1. Create the org (free plan) and one machine account.
2. Create the keys above. Fine-grained keys need Contents and Pull requests (read and write) on the org's repos; the machine's key lives on its own account.
3. Seed the fixtures (safe to run again, it reuses what exists):

   ```bash
   node scripts/seed-test-org.mjs --org <org> --owner-user <your-login> --machine <machine-login>
   ```

   The seed uses `RMD_TEST_OWNER_CLASSIC_TOKEN` when set and falls back to `RMD_TEST_OWNER_FG_TOKEN`. If only a fine-grained key is set it needs, on the repositories it creates, Administration (write, to create repos and invite the collaborator), Contents (write) and Pull requests (write). If a call is refused with HTTP 403 the script prints the permission GitHub says is missing (never the key). `--owner-user` must match the owner key's own login; the script stops if it does not.

   It creates `rmd-own`, `rmd-org`, `rmd-collab` (machine invited with write access), `rmd-public`, and the machine's fork of `rmd-public` with a PR that allows edits from maintainers. Each holds `docs/guide.md` (CRLF), `docs/spec.md` (LF, one-line paragraphs, a fenced code block) and an open PR changing some lines of each. Without `--machine` (or a machine key) the collaborator and fork rows are skipped.
4. App user tokens: register the dev app (`node scripts/setup-github-app.mjs --dev --url http://localhost:5173`), switch on Device Flow in its settings, install it on the test org, then for each account run `node scripts/get-app-user-token.mjs` and keep the printed key.

## What the tests touch

Only the test org and your `rmd-own` repo (and the machine's fork of `rmd-public` for S5). Every pending review a test creates is deleted after the test. Every thread is posted on a fresh throwaway branch and PR, which are closed and deleted at the end.

## Reading the results

Each test asserts the documented hypothesis. A failure is a finding: record what GitHub did in `docs/spikes/2026-12-spike-results.md`, then change the assertion to the observed behaviour so a later GitHub change shows up as a red run.
