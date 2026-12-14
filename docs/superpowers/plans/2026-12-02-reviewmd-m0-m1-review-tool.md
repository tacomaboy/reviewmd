# Review-MD M0 + M1 (Foundations and Review Tool) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship Review-MD's review-only release. A user can sign in either way, open a PR, read its Markdown files rendered with GitHub's comments aligned in a margin with yellow earmarks, comment, reply, @mention, resolve, and submit a review (Comment / Approve / Request changes) safely. The goal also covers the foundations and the spikes that M2 (editing) builds on.

**Architecture:** One repo deploys two Cloudflare Workers.
- The **app** Worker serves the React SPA plus `/api/*`: GitHub App sign-in and a PR-bound GitHub gateway proxy.
- The **vault** Worker serves a dependency-free site on its own origin. It holds users' own GitHub tokens and runs the same PR-bound gateway inside a hidden iframe.
- Both gateways run one shared, dependency-free operation catalog and executor (`shared/gateway`), so the app never holds a token.
- Untrusted Markdown is rendered read-only through Milkdown with URL validators and DOMPurify. Mermaid runs only in sandboxed opaque-origin frames.

**Tech Stack:** TypeScript 5, React 19, Vite + `@cloudflare/vite-plugin` 1.x, Wrangler 4.x, Milkdown kit 7.23.1, unified/remark (remark-parse, remark-gfm, remark-frontmatter), CodeMirror 6, DOMPurify, Mermaid (in sandbox only), Vitest (+ `@cloudflare/vitest-pool-workers`, happy-dom, fake-indexeddb), Playwright, esbuild (sandbox bundle).

**Spec:** `docs/superpowers/specs/2026-12-01-reviewmd-design.md`. Section references below (§7.8 etc.) point into it. Read it before any task.

**Out of scope for this plan:** M2 (WYSIWYG editing, splice saving, Propose change, Accept, Commit, image paste, Mermaid editing, split view, unsaved-edits store, Git LFS detection, fork-PR editing) and M3 (Trusted Types enforcement, full adversarial review, WAF rule and usage alert, launch on the owner's domain, Deploy button). Each gets its own plan.

**Deliberate change from spec §12:** spike S9 and the splice module move from M0 to the start of the M2 plan. Nothing in M1 saves documents, Milkdown's upstream block preservation is not in a release yet (latest 7.23.1), and Task 15's source map is the load half that M2 builds on.

## Global Constraints

- **Repo:** `tacomaboy/reviewmd` on GitHub, **private until M3 launch** (the owner flips it public). MIT license. App at the repo root; vault in `vault/`.
- **`shared/`** imports nothing from `node_modules`. The vault bundle and the Worker both use it, and the vault "runs no third-party code beyond what it needs for crypto and WebAuthn" (§8.3). The vault itself has no npm runtime dependencies.
- **Exact pins:**
  - `@milkdown/*` 7.23.1 for M1. Never below 7.21.3. No `@milkdown/crepe`, no `plugin-emoji`, no `@milkdown/components` link tooltips.
  - `prosemirror-view` ≥ 1.42.3.
  - `dompurify` ≥ 3.4.17.
  - `mermaid` ≥ 11.16.1: the newest release at least 7 days old at install time.
  - `@cloudflare/vite-plugin` 1.x.
  - `wrangler` 4.x.
- **Installs:** lockfile committed, `npm ci` only, `.npmrc` sets `ignore-scripts=true`, and any needed install script is allow-listed in the README.
- **GitHub requests:** headers `X-GitHub-Api-Version: 2026-03-10`, `Accept: application/vnd.github+json` (or the operation's fixed media type), and `User-Agent: Review-MD/<package.json version>`. Upstream origin from config, default `https://api.github.com`. `redirect: "manual"`.
- **GitHub App:**
  - Permissions: Contents read/write, Pull requests read/write, Metadata read.
  - No organization permissions, no Workflows, webhooks inactive, "Request user authorization (OAuth) during installation" off, expiring user tokens on, public app.
- **Cookies:**
  - `__Host-rmd_s` (access; HttpOnly, Secure, SameSite=Strict, Path=/, Max-Age 28800).
  - `__Host-rmd_r` (refresh; same flags; absolute cap of 30 days inside the payload).
  - `__Host-rmd_oauth` (SameSite=Lax, Max-Age 600).
  - Sealing: AES-256-GCM, 96-bit random IV, key derived with HKDF-SHA256 from `SESSION_KEY`, additional data = `cookieName|purpose|v1|kid`.
- **Vault crypto:**
  - Token encryption: AES-GCM.
  - Data key wrapped by a WebAuthn PRF output, or by a passphrase via PBKDF2-SHA256 with 600,000 iterations and a 16-byte salt.
  - "Stays unlocked" window: 8 hours (my call, defining §7.1's "once per session"). Ends early on Lock or sign-out.
- **Limits (§3, §7):**
  - Documents: 1,048,576 bytes; parse guard timeout 2,000 ms (my calls; the spec says "a document size cap").
  - Per document: at most 200 images and 50 Mermaid diagrams. Per image: at most 10 MB (my call).
  - Comment bodies: at most 65,536 characters.
  - Polling: 30,000 ms, stopping after 600,000 ms idle.
  - Mutations: at least 1,000 ms apart, at most 20 per minute per session (my call for the cap).
- **Markdown files:** `.md` and `.markdown`. PR links: `https://github.com/o/r/pull/n[/…]` and `o/r#n`. The open PR lives in the URL fragment `#/o/r/pull/n`.
- **Never log** tokens, cookies, request bodies, GraphQL variables, paths or query strings of `/api/*`. Errors return `{ code, message, requestId }` with generic messages.
- **All user-facing copy** is plain language, with no jargon such as "PAT", "OAuth" or "hunk". Say "your own key", "Sign in with GitHub", "lines this PR changed".
- **Test commands:**

  | Command | Runs |
  |---|---|
  | `npm test` | Vitest projects shared, app, vault, worker |
  | `npm run test:e2e` | Playwright |
  | `npm run test:contract` | Live GitHub, only on demand |
  | `npm run typecheck` | Type checks |
  | `npm run build` | Build |
  | `npm run lint` | Lint |

## Review Focus

1. **Files with CRLF line endings, a byte-order mark, mixed endings or CR-only endings.** Comments must land on the same lines GitHub numbers. CR-only files get coarse mapping, never wrong lines. *(Task 15 test `line numbers match GitHub for CRLF/BOM/mixed/CR`.)*
2. **A PR with no Markdown files, or only removed ones.** It shows a clear empty state listing what the PR does contain, and never crashes or shows a blank page. *(Task 14 test `empty state when PR has no openable Markdown`.)*
3. **A key or session that stops working mid-review** (key revoked or expired, GitHub App session past its 30-day cap). The user sees which owner's key failed and gets a one-click way to fix it. Drafts are on GitHub, so nothing is lost. *(Task 11 test `vault reports unauthorized with owner`; Task 13 test `401 token_expired triggers one refresh then reauth`.)*
4. **LLM-style documents: one very long line per paragraph with many github.com comments on the same line.** The whole paragraph is highlighted, cards stack without overlapping, and the earmark shows a count. *(Task 20 test `many threads on one long line stack and show count`.)*
5. **GitHub rate limit or secondary limit hit** (403/429 with `retry-after` or `x-ratelimit-remaining: 0`). The user sees "GitHub asked Review-MD to slow down; retrying at HH:MM", writes are queued rather than dropped, and polling backs off. *(Task 4 test `rate limited maps to retryAfterSec`; Task 13 test `write hitting rate_limited is queued…`; Task 23 test `poller backs off on rate_limited`.)*

---

## File Structure

```
reviewmd/
  package.json  package-lock.json  .npmrc  .gitignore  .dev.vars.example  LICENSE  README.md  SECURITY.md  CLAUDE.md
  tsconfig.json  tsconfig.app.json  tsconfig.worker.json  tsconfig.vault.json  tsconfig.node.json
  vite.config.ts  wrangler.jsonc  vitest.config.ts  playwright.config.ts  index.html
  public/_headers.template          # rendered to public/_headers by scripts/write-headers.mjs
  public/sandbox/mermaid.html       # static sandbox page (script built from sandbox/)
  shared/                           # dependency-free; used by app, worker, vault
    gateway/types.ts catalog.ts queries.ts execute.ts limiter.ts errors.ts
    diff/hunks.ts
    metadata.ts
    vault-protocol.ts
  worker/                           # app Worker (/api/* only)
    index.ts config.ts seal.ts cookies.ts auth.ts guards.ts proxy.ts headers.ts
  vault/                            # vault site, own Vite + Wrangler config, no runtime deps
    vite.config.ts wrangler.jsonc gateway.html keys.html public/_headers.template
    src/crypto.ts store.ts prf.ts unlock.ts wallet.ts gateway-frame.ts keys-ui.ts validate-token.ts
  sandbox/mermaid-sandbox.ts        # bundled to public/sandbox/mermaid-sandbox.js (IIFE)
  src/                              # app (React)
    main.tsx App.tsx routes.ts config.ts
    gateway/worker-gateway.ts vault-client.ts use-gateway.ts
    auth/SignIn.tsx session.ts
    pr/use-pull-request.ts FileList.tsx states.ts InstallBanner.tsx
    doc/source.ts sourcemap.ts sanitize.ts parse-guard.ts parse-worker.ts images.ts
    doc/renderer/editor.ts schema.ts nodes/{frontmatter,html-block,alert,mermaid,code}.ts
    doc/SourceView.tsx DocumentView.tsx
    mermaid/frame-manager.ts
    review/threads.ts layout.ts earmarks.ts Margin.tsx ThreadCard.tsx Composer.tsx drafts.ts mentions.ts SubmitPanel.tsx submit-rules.ts
    live/poller.ts
    storage/recent-prs.ts prefs.ts
    theme/theme.ts
  test/mock-github/fixtures.ts handlers.ts server.ts
  test/e2e/*.spec.ts
  test/corpus/xss/*  test/corpus/markdown/*
  contract/*.contract.test.ts  contract/README.md
  scripts/write-headers.mjs build-sandbox.mjs setup-github-app.mjs check-deploy.mjs seed-test-org.mjs get-app-user-token.mjs
  docs/superpowers/specs/…  docs/superpowers/plans/…  docs/spikes/2026-12-spike-results.md
  .github/workflows/ci.yml contract.yml  .github/dependabot.yml  .github/CODEOWNERS
```

---

## M0 — Foundations

### Task 1: Repository, two-Worker scaffold and project docs

**Files:**
- Create: everything at the repo root listed in File Structure, except `shared/`, `src/` internals and `test/`. Specifically:
  - `package.json`, `.npmrc`, `.gitignore`, `.dev.vars.example`, `LICENSE` (MIT, "Jason"), `README.md`, `CLAUDE.md`, the tsconfigs, `vite.config.ts`, `wrangler.jsonc`, `vitest.config.ts`, `index.html`
  - `src/main.tsx`, `src/App.tsx`, `worker/index.ts`, `worker/config.ts`
  - `vault/vite.config.ts`, `vault/wrangler.jsonc`, `vault/gateway.html`, `vault/keys.html`
  - `public/_headers.template`, `vault/public/_headers.template`, `scripts/write-headers.mjs`
- Move in: `docs/superpowers/specs/2026-12-01-reviewmd-design.md` (already in place) and this plan.
- Test: `worker/config.test.ts`, `scripts/write-headers.test.mjs`

**Interfaces:**
- Produces:
  - `worker/index.ts` default export `{ fetch(req, env, ctx) }`, which routes `/api/*`.
  - `Env` type in `worker/config.ts` with fields:
    - Strings: `GITHUB_APP_CLIENT_ID?`, `GITHUB_APP_CLIENT_SECRET?`, `GITHUB_APP_SLUG?`, `SESSION_KEY?`, `SESSION_KEY_PREVIOUS?`, `SESSION_KID?`, `GITHUB_API_ORIGIN`, `GITHUB_WEB_ORIGIN`, `APP_ORIGIN`, `VAULT_ORIGIN`.
    - Rate-limit bindings: `AUTH_LIMITER`, `PROXY_LIMITER`, `WRITE_LIMITER`.
  - `handleConfig(env: Env): Response` returns JSON `{ githubApp: boolean, appSlug: string | null, vaultOrigin: string }`.
  - `scripts/write-headers.mjs` exports `renderHeaders(template: string, vars: { APP_ORIGIN: string; VAULT_ORIGIN: string }): string` and fails when any rendered line exceeds 2,000 characters.

- [ ] **Step 1: Create the GitHub repo and local git**

Run: `gh repo create tacomaboy/reviewmd --private --description "Review GitHub PR Markdown as rendered documents with comments in the margin"`. Then, in `C:\Users\jason\Desktop\LLM Projects\Review-MD`, run `git init -b main` and `git remote add origin https://github.com/tacomaboy/reviewmd.git`.
Expected: the repo exists and `git remote -v` shows origin.

- [ ] **Step 2: Write the failing tests**

```ts
// worker/config.test.ts
test('config reports githubApp false when any App secret is missing', async () => {
  const res = handleConfig({ ...baseEnv, GITHUB_APP_CLIENT_SECRET: undefined });
  expect(await res.json()).toEqual({ githubApp: false, appSlug: null, vaultOrigin: 'http://localhost:5174' });
});
test('config reports githubApp true with slug when all secrets present', …expect githubApp true, appSlug 'reviewmd-dev');
test('unknown /api path returns 404 JSON with requestId', …);
// scripts/write-headers.test.mjs
test('renders app CSP with frame-src vault origin and script-src /assets/ path', …);
test('throws when a rendered line exceeds 2000 characters', …);
```

- [ ] **Step 3: Run them and confirm they fail**

Run: `npm test -- worker/config scripts/write-headers`
Expected: FAIL (modules not found).

- [ ] **Step 4: Implement the scaffold**
- `wrangler.jsonc` (app):
  - `name` `reviewmd`, `main` `worker/index.ts`, `compatibility_date` = the day of the first deploy.
  - `assets.not_found_handling` `"single-page-application"`, `assets.run_worker_first` `["/api/*"]`.
  - `observability.enabled` true, with invocation logs off for `/api/auth/*`, per the CLAUDE.md rule.
  - `ratelimits`: AUTH_LIMITER 20 per 60 s, PROXY_LIMITER 600 per 60 s, WRITE_LIMITER 20 per 60 s.
  - `vars`: `GITHUB_API_ORIGIN`, `GITHUB_WEB_ORIGIN`, `APP_ORIGIN`, `VAULT_ORIGIN`.
- `vault/wrangler.jsonc`: `name` `reviewmd-vault`, assets only, no `main`.
- `public/_headers.template` holds the app CSP exactly as §9.1 item 6, with `{{APP_ORIGIN}}` and `{{VAULT_ORIGIN}}` placeholders and `/sandbox/*` rules (CSP sandbox; no CORP). `vault/public/_headers.template` holds `frame-ancestors {{APP_ORIGIN}}`, `default-src 'none'`, `script-src 'self'`, `connect-src https://api.github.com`, `style-src 'self'`.
- `package.json` scripts:
  - `dev`: app Vite on 5173.
  - `dev:vault`: vault Vite on 5174.
  - `build`: write-headers + build-sandbox + both Vite builds.
  - `deploy`: build + `wrangler deploy` + `wrangler deploy -c vault/wrangler.jsonc`.
  - Plus `test`, `test:e2e`, `test:contract`, `typecheck`, `lint`.
- `CLAUDE.md` holds the project rules, one line each:
  - the spec and plan paths;
  - `shared/` has no dependencies;
  - the security pins;
  - every GitHub call goes through the gateway catalog;
  - never log secrets;
  - keep the README's run instructions accurate.
- `README.md` holds the local dev instructions (`npm ci`, `npm run dev` + `npm run dev:vault`, `.dev.vars` from the example).

- [ ] **Step 5: Run tests, typecheck and build**

Run: `npm test -- worker/config scripts/write-headers && npm run typecheck && npm run build`
Expected: PASS. `dist/client/_headers` contains the rendered CSP, and the vault build output contains only `gateway.html`, `keys.html` and its assets.

- [ ] **Step 6: Commit and push**

```bash
git add -A && git commit -m "chore: scaffold app and vault Workers, design and plan docs"
git push -u origin main
```

### Task 2: CI, supply-chain settings, deploy checks

**Files:**
- Create: `.github/workflows/ci.yml`, `.github/workflows/contract.yml`, `.github/dependabot.yml`, `.github/CODEOWNERS`, `SECURITY.md`, `scripts/check-deploy.mjs`
- Test: `scripts/check-deploy.test.mjs`

**Interfaces:**
- Produces: `checkDeploy({ appOrigin, vaultOrigin, fetch }): Promise<string[]>`, which returns a list of failures (empty means pass):
  - The app deep link `/#/x` and `/some/deep/path` must carry a CSP containing `frame-ancestors 'none'`.
  - On the vault host, `/`, `/index.html`, `/sandbox/mermaid.html` and `/assets/x.js` must return 404.
  - On the vault host, `/keys.html` must return 200 with `frame-ancestors` equal to the app origin.

- [ ] **Step 1: Write the failing tests** — `checkDeploy` against a stub fetch:

```ts
test('passes when CSP present on deep links and vault serves only vault files', …expect(failures).toEqual([]));
test('fails when vault host serves index.html', …expect(failures).toContain('vault host served / (expected 404)'));
test('fails when deep link lacks CSP', …);
```

- [ ] **Step 2: Run, expect FAIL.** `npm test -- scripts/check-deploy`
- [ ] **Step 3: Implement**
- `checkDeploy` as specified.
- `ci.yml`:
  - Triggers on push and pull_request, with `permissions: contents: read`.
  - Actions pinned by full commit SHA.
  - Steps: `npm ci`, `lint`, `typecheck`, `test`, `build`, then `test:e2e` (Playwright, Chromium).
- `contract.yml`: `workflow_dispatch` only, running `npm run test:contract` with the secrets `RMD_TEST_OWNER_FG_TOKEN`, `RMD_TEST_OWNER_CLASSIC_TOKEN`, `RMD_TEST_MACHINE_FG_TOKEN`, `RMD_TEST_MACHINE_CLASSIC_TOKEN`, `RMD_TEST_APP_USER_TOKEN_OWNER`, `RMD_TEST_APP_USER_TOKEN_MACHINE` and the variable `RMD_TEST_ORG`.
- `dependabot.yml`: npm and github-actions ecosystems, weekly, `cooldown: default-days: 7`, with groups for minor and patch updates.
- `CODEOWNERS`: `@tacomaboy` on `shared/ worker/ vault/ sandbox/ src/doc/ public/_headers.template`.
- `SECURITY.md` stub: how to report vulnerabilities, the honest-code caveat and the accepted risks, as in §9.2 and §9.3.
- [ ] **Step 4: Run, expect PASS.** Push to a branch and confirm CI is green.
- [ ] **Step 5: Commit.** `git commit -m "ci: add CI, contract workflow, dependabot, CODEOWNERS, deploy checks"`

### Task 3: Test org (owner step), contract harness and spikes S1–S7

**Order:** hand the owner the checklist below as soon as Task 2 is done. Write and run the contract tests after Task 4, because they call its executor. The S3 GitHub App rows also wait for Task 8.

**Owner step (blocking for this task only; Tasks 4–15 continue meanwhile):** the executor gives the owner this checklist and waits.
1. Create a GitHub org `reviewmd-test-<owner>` (free plan).
2. Create one machine account, which GitHub allows one per person for automation.
3. Create tokens and add them as repository secrets in `tacomaboy/reviewmd` (names as in Task 2):
   - fine-grained tokens (owner on the test org, machine on its own account);
   - classic tokens with `repo` scope (owner and machine).
4. Register the dev GitHub App with `node scripts/setup-github-app.mjs --dev` (built in Task 8; if Task 8 is not done yet, the S3 app-token rows wait). Enable device flow on it, install it on the test org, and get user tokens with `node scripts/get-app-user-token.mjs`.

**Files:**
- Create: `contract/README.md`, `contract/vitest.config.ts`, `contract/env.ts`, `scripts/seed-test-org.mjs`, `scripts/get-app-user-token.mjs`, `contract/review-mechanics.contract.test.ts` (S1, S2, S6), `contract/token-matrix.contract.test.ts` (S3, S4, S5), `contract/commit-size.contract.test.ts` (S7), `docs/spikes/2026-12-spike-results.md`

**Interfaces:**
- Consumes: the persisted queries in `shared/gateway/queries.ts` (Task 4). Contract tests call `createExecutor` (Task 4) where possible, so the operations under test are the real ones.
- Produces: `docs/spikes/2026-12-spike-results.md`, a table with one row per spike: question, observed behavior, evidence (test name plus date), and the decision. These tasks read it:
  - Task 21 (S1 replies, S2 anchoring, S3 `assignableUsers`);
  - Task 11 (S3 fine-grained permissions, S4);
  - Plan 2 (S5, S6, S7).

**Fixture matrix**, seeded by `scripts/seed-test-org.mjs`. Each repo holds `docs/guide.md` (CRLF), `docs/spec.md` (LF, one-line paragraphs, with a fenced code block) and an open PR that changes some lines of each.

| Repo | Owner token role | Machine account role |
|---|---|---|
| `<owner>/rmd-own` (personal) | owner | none |
| `<org>/rmd-org` | org owner | none |
| `<org>/rmd-collab` | org owner | outside collaborator (write) |
| `<org>/rmd-public` (public) | org owner | public non-member |
| machine's fork of `rmd-public`, PR to upstream with "allow edits from maintainers" | maintainer | fork owner |

- [ ] **Step 1: Write the contract tests, each asserting the documented hypothesis:**

```ts
test('S1 reply via addPullRequestReviewThreadReply without review id joins existing pending review', …
  expect(reply.state).toBe('PENDING'));
test('S1 reply with no pending review posts immediately', …expect(reply.state).toBe('SUBMITTED'));
test('S2 thread added to pending review after head moves anchors to review.commit line numbers', …);
test('S6 four-backtick suggestion fence renders as applicable suggestion in body_html', …
  expect(bodyHtml).toContain('js-suggested-changes'));   // record the actual marker found
test.each(MATRIX)('S3 %s can resolveReviewThread / addPullRequestReviewThread / createCommitOnBranch / read assignableUsers', …);
test('S4 fine-grained token for owner A reads reviewThreads of owner B public PR via GraphQL', …);
test('S5 %s can createCommitOnBranch on fork head with maintainer edits', …);
test('S7 createCommitOnBranch accepts image of N bytes', …binary search over 64KiB..8MiB, record max);
```

- [ ] **Step 2: Run** `npm run test:contract`. Expect some failures; failures are findings.
- [ ] **Step 3: Record and settle.** Write each observed behavior into `docs/spikes/2026-12-spike-results.md`. Update each failing test to assert the observed behavior, so a GitHub change shows up as a red contract run. Then add a one-line "Spike result" note to Tasks 11, 21 and 22 of this plan wherever the result changes them.
- [ ] **Step 4: Run** `npm run test:contract`. Expected: PASS (asserting observed behavior).
- [ ] **Step 5: Commit.** `git commit -m "test: contract harness and spike results S1-S7"`

### Task 4: Gateway catalog, persisted queries and executor

**Files:**
- Create: `shared/gateway/types.ts`, `shared/gateway/errors.ts`, `shared/gateway/catalog.ts`, `shared/gateway/queries.ts`, `shared/gateway/execute.ts`, `shared/gateway/limiter.ts`
- Test: `shared/gateway/catalog.test.ts`, `shared/gateway/execute.test.ts`, `shared/gateway/limiter.test.ts`

**Interfaces:**
- Produces (`types.ts`):

```ts
export type PrRef = { owner: string; repo: string; number: number };
export type OpName =
  | 'getViewer' | 'getPullRequest' | 'listPrFiles' | 'getFileText' | 'getImageBlob' | 'resolvePath'
  | 'renderMarkdown' | 'listThreads' | 'pollPr' | 'getPendingReview' | 'createPendingReview'
  | 'addDraftThread' | 'replyToThread' | 'updateDraft' | 'deleteDraft' | 'submitReview'
  | 'discardReview' | 'resolveThread' | 'unresolveThread' | 'searchMentionable' | 'getWriteAccess';
export interface OpVars { /* one entry per OpName, e.g. */
  getFileText: { ref: string; path: string };            // ref = head or merge-base SHA of this PR
  addDraftThread: { reviewId: string; path: string; body: string; subjectType: 'LINE' | 'FILE';
                    line?: number; startLine?: number };  // side/startSide always RIGHT
  submitReview: { reviewId: string; event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'; body: string;
                  expectedHeadOid: string };
  /* … the rest as needed by Tasks 14–23 … */ }
export type PullRequestInfo = { nodeId: string; title: string; state: 'OPEN' | 'CLOSED' | 'MERGED'; isDraft: boolean;
  locked: boolean; repoArchived: boolean; headRefDeleted: boolean; isCrossRepository: boolean;
  author: string | null; viewerDidAuthor: boolean; headOid: string; baseOid: string;
  participants: string[] };                  // author, reviewers, requested reviewers, commenters, assignees, in that order
export type PrFile = { path: string; previousPath: string | null;
  status: 'added' | 'modified' | 'removed' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  patch: string | null; blobSha: string; binary: boolean };
export type WriteAccess = { viewerCanEditFiles: boolean; viewerCanPush: boolean | null; appInstalled: boolean | null;
  viewerPermission: 'ADMIN' | 'MAINTAIN' | 'WRITE' | 'TRIAGE' | 'READ' | null };   // appInstalled null in mode 1
export type Comment = { id: string; author: { login: string; avatarUrl: string } | null; association: string;
  body: string; bodyHtml: string; createdAt: string; updatedAt: string; state: 'PENDING' | 'SUBMITTED';
  editor: string | null };
export type Thread = { id: string; path: string; subjectType: 'LINE' | 'FILE'; line: number | null;
  startLine: number | null; originalLine: number | null; isResolved: boolean; isOutdated: boolean;
  viewerCanResolve: boolean; viewerCanUnresolve: boolean; viewerCanReply: boolean; comments: Comment[] };
export type PollDigest = { headOid: string; updatedAt: string;
  threads: { id: string; isResolved: boolean; commentCount: number; lastUpdated: string }[] };
export interface OpData { getPullRequest: PullRequestInfo; listPrFiles: PrFile[]; getWriteAccess: WriteAccess;
  listThreads: Thread[]; pollPr: PollDigest; /* … the rest typed alongside their queries … */ }
export type GatewayErrorCode = 'invalid' | 'unauthorized' | 'token_expired' | 'forbidden' | 'not_installed'
  | 'not_found' | 'rate_limited' | 'write_cap' | 'conflict' | 'head_moved' | 'upstream' | 'locked';
export type GatewayError = { code: GatewayErrorCode; message: string; retryAfterSec?: number; owner?: string };
export type OpRequest<N extends OpName = OpName> = { op: N; pr: PrRef; vars: OpVars[N] };
export type OpResult<N extends OpName = OpName> = { ok: true; data: OpData[N] } | { ok: false; error: GatewayError };
export interface Gateway { call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> }
```

- `catalog.ts`:
  - `validateRequest(x: unknown): { ok: true; req: OpRequest } | { ok: false; message: string }`.
  - `CATALOG[op].write: boolean`.
  - Owner must match `^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$`, repo `^[A-Za-z0-9._-]{1,100}$`, number a positive safe integer. Unknown keys in `vars` are rejected.
  - Paths are rejected when they contain `..` segments, a leading `/`, a backslash, NUL or `%`.
  - Bodies are capped at 65,536 characters.
- `queries.ts`: one exported string constant per GraphQL operation, named `RMD_<OpName>`. Nothing else may send GraphQL.
- `execute.ts`:
  - `createExecutor(o: { fetch: typeof fetch; getToken(pr: PrRef): Promise<string | null>; apiOrigin: string; userAgent: string; limiter: WriteLimiter; now?: () => number }): Gateway & { bindPr(pr: PrRef): Promise<BoundPr> }`.
  - `BoundPr = { nodeId: string; headRepo: { owner: string; repo: string }; headRef: string; headOid: string; baseOid: string; mergeBaseOid: string; changedPaths: Set<string>; viewerDidAuthor: boolean }`, cached 30 s per PR.
  - Thread operations check that the thread belongs to the bound PR: first against the IDs cached from the last `listThreads`, otherwise with a `node(id)` query.
  - The executor is two halves, so the Worker can stream instead of parse (§8.2, 10 ms CPU):
    - `prepare(req: OpRequest, bound: BoundPr): UpstreamRequest` builds the upstream request and runs every rule. `UpstreamRequest = { url: string; method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }`.
    - `decode<N>(op: N, res: { status: number; headers: Headers; body: unknown }): OpResult<N>` maps status, rate-limit headers and GraphQL `errors`/`null` results.
    - `CATALOG[op].stream: boolean` marks reads whose body no server-side rule needs: `getFileText`, `getImageBlob`, `listPrFiles`, `listThreads`, `pollPr`, `renderMarkdown`, `searchMentionable`.
- `limiter.ts`: `class WriteLimiter { constructor(o: { minSpacingMs: number; maxPerMinute: number; now?: () => number; sleep?: (ms: number) => Promise<void> }); run<T>(fn: () => Promise<T>): Promise<T> }`. Over the cap it rejects with `GatewayError` `write_cap`.

- [ ] **Step 1: Write the failing tests**

```ts
test('rejects unknown op, extra vars keys, bad owner, path traversal', …each returns ok:false);
test('getFileText refuses a ref that is neither head nor merge-base of the bound PR', … error.code 'forbidden');
test('resolveThread refuses a thread id not belonging to the PR', … error.code 'forbidden');
test('submitReview with expectedHeadOid != bound headOid returns head_moved', …);
test('sends only persisted query text, pinned API version header, User-Agent, redirect manual', …inspect stub fetch);
test('maps 401 to unauthorized with owner, 404 to not_found, 403 resource-not-accessible to not_installed', …);
test('rate limited maps to retryAfterSec', …403 + x-ratelimit-remaining 0 + reset → retryAfterSec; 429 retry-after:7 → 7);
test('graphql thread:null on addDraftThread maps to invalid', …);
test('limiter spaces writes by 1000ms and caps 20 per minute', …fake clock);
test('decode of a raw body equals what the full executor returns for the same response', …for every stream op);
```

- [ ] **Step 2: Run, expect FAIL.** `npm test -- shared/gateway`
- [ ] **Step 3: Implement** the catalog, queries and executor per the interfaces. GraphQL requests are only `{ query: RMD_x, variables }`. REST operations build a URL from a fixed template, and `encodeURIComponent` each path segment.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.** `git commit -m "feat(shared): PR-bound gateway catalog, persisted queries, executor, write limiter"`

### Task 5: Diff-hunk parser

**Files:** Create `shared/diff/hunks.ts`; Test `shared/diff/hunks.test.ts`

**Interfaces:**
- Produces:
  - `parsePatch(patch: string): Hunk[]`
  - `Hunk = { index: number; newStart: number; newCount: number; rightLines: number[]; addedLines: number[] }`
  - `buildLineIndex(hunks: Hunk[] | null): LineIndex`. `null` means no patch: nothing is commentable and nothing counts as added.
  - `LineIndex = { hunkOf(line: number): number | undefined; isAdded(line: number): boolean; sameHunk(start: number, end: number): boolean }`

- [ ] **Step 1: Write the failing tests**

```ts
test('context and + lines get RIGHT numbers; - lines do not advance', …);
test('"\\ No newline at end of file" is ignored', …);
test('sameHunk false across hunks, true within', …);
test('null patch → nothing commentable', …expect(idx.hunkOf(1)).toBeUndefined());
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(shared): diff hunk parser`.

### Task 6: Review-MD comment metadata

**Files:** Create `shared/metadata.ts`; Test `shared/metadata.test.ts`

**Interfaces:**
- Produces:

```ts
export type AnchorQuote = { exact: string; prefix: string; suffix: string };   // prefix/suffix ≤ 32 chars
export type AnchorMeta = { v: 1; path: string; line: number; blobSha: string; quote: AnchorQuote };
export type ProposalMeta = { v: 1; path: string; startLine: number; endLine: number; blobSha: string;
                             original: string; replacement: string };
export function encodeAnchorComment(body: string, a: AnchorMeta, o: { visibleQuote: boolean }): string;
export function encodeProposalComment(intro: string, p: ProposalMeta): string;   // intro + ```diff block + marker
export function parseReviewMdMeta(firstCommentBody: string, threadPath: string):
  | { kind: 'anchor'; meta: AnchorMeta }
  | { kind: 'proposal'; meta: ProposalMeta; consistent: boolean }
  | null;
```

- Markers: `<!-- reviewmd:anchor v1 <base64url JSON> -->` and `<!-- reviewmd:proposal v1 … -->`.
- A visible quote is rendered as Markdown blockquote lines with `>` before the body.
- The diff fence is longer than any backtick run in its contents.

- [ ] **Step 1: Write the failing tests**

```ts
test('anchor round-trips and visible quote is a blockquote', …);
test('ignores metadata whose path differs from the thread path', …toBeNull());
test('proposal whose visible diff differs from regenerated diff is inconsistent', …consistent false);
test('rejects oversize, malformed base64, wrong version, extra keys', …toBeNull());
test('encode refuses bodies over 65536 chars', …toThrow());
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(shared): anchor and proposal comment metadata`.

## M1 — Sign-in (mode 2: Sign in with GitHub)

### Task 7: Cookie sealing and cookie handling

**Files:** Create `worker/seal.ts`, `worker/cookies.ts`; Test `worker/seal.test.ts`, `worker/cookies.test.ts` (Vitest, workers pool)

**Interfaces:**
- Produces:
  - `type Purpose = 'session' | 'refresh' | 'oauth'`
  - `loadKeyRing(env: Env): Promise<KeyRing | null>`
  - `seal(ring: KeyRing, purpose: Purpose, cookieName: string, payload: object): Promise<string>`, with format `v1.<kid>.<ivB64u>.<ctB64u>`
  - `unseal<T>(ring: KeyRing, purpose: Purpose, cookieName: string, value: string): Promise<T | null>`
  - `readCookies(req: Request): Map<string, string> | 'duplicate'`
  - `serializeCookie(name: string, value: string, o: { maxAge: number; sameSite: 'Strict' | 'Lax' }): string`, always `HttpOnly; Secure; Path=/`
  - Constants `COOKIE_SESSION`, `COOKIE_REFRESH`, `COOKIE_OAUTH`
  - `SessionPayload = { at: string; exp: number; uid: number; login: string; sid: string; gen: number }`
  - `RefreshPayload = { rt: string; rexp: number; uid: number; sid: string; gen: number; cap: number }`

- [ ] **Step 1: Write the failing tests**

```ts
test('seal/unseal round-trips', …);
test('value sealed for __Host-rmd_r does not unseal as __Host-rmd_s (AAD binds name+purpose)', …toBeNull());
test('previous key still unseals; unknown kid returns null', …);
test('duplicate cookie names → "duplicate"', …);
test('serializeCookie never emits Domain and always HttpOnly Secure Path=/', …);
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement** with Web Crypto: HKDF-SHA256 with info `reviewmd/<purpose>/v1` → AES-256-GCM, a random 12-byte IV, and additional data `${cookieName}|${purpose}|v1|${kid}`. **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(worker): cookie sealing`.

### Task 8: GitHub App sign-in, refresh, sign-out, setup script

**Files:**
- Create: `worker/auth.ts`, `scripts/setup-github-app.mjs`, `scripts/get-app-user-token.mjs`
- Modify: `worker/index.ts` (routes)
- Test: `worker/auth.test.ts` (workers pool, with `fetchMock` for github.com)

**Interfaces:**
- Consumes: Task 7 sealing and cookies; `Env`.
- Produces these routes:

| Route | Behavior |
|---|---|
| `GET /api/auth/login?returnTo=` | 302 to `${GITHUB_WEB_ORIGIN}/login/oauth/authorize` |
| `GET /api/auth/callback` | 303 to the validated `returnTo` |
| `POST /api/auth/refresh` | 200 `{ exp, gen }`, 401 `{ code: 'reauth' }` or 409 `{ code: 'refresh_reused' }` |
| `POST /api/auth/logout` | 204 |
| `POST /api/auth/logout-everywhere` | 204 |
| `GET /api/session` | 200 `{ login, uid, exp, gen }` or 401 |

- `isSafeReturnTo(s: string): boolean` accepts only `/` or `/#/...` paths: no `//` and no backslashes.

- [ ] **Step 1: Write the failing tests**

```ts
test('login sets __Host-rmd_oauth (Lax, 600) and redirects with state, S256 challenge, exact redirect_uri', …);
test('state carries at least 128 bits of randomness', …decoded state length >= 16 bytes);
test('auth routes over AUTH_LIMITER (keyed by CF-Connecting-IP) return 429 without calling GitHub', …);
test('callback rejects missing/mismatched state (constant-time compare) with 400', …);
test('callback rejects token response lacking expires_in or refresh_token', …400 'app_misconfigured');
test('callback sets __Host-rmd_s and __Host-rmd_r with matching uid/sid and clears oauth cookie', …);
test('callback ignores installation_id and setup_action query params', …);
test('isSafeReturnTo rejects //evil, /\\evil, https://evil, javascript:', …);
test('refresh with reused refresh token returns 409 refresh_reused and clears cookies', …);
test('refresh past absolute cap returns 401 reauth', …);
test('logout redeems refresh token once, revokes the new access token, clears cookies', …
  expect(fetchMock calls).toEqual([POST access_token grant_type=refresh_token, DELETE /applications/{id}/token]));
test('logout-everywhere calls DELETE /applications/{client_id}/grant', …);
test('session/refresh/logout require Origin === APP_ORIGIN and X-ReviewMD header', …403);
```

- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** the routes. The token exchange and refresh send `client_id`, `client_secret`, `code`/`refresh_token`, `code_verifier`, and `Accept: application/json`. They check both the HTTP status and the `error` field.
  - `setup-github-app.mjs --dev|--prod --url <origin>` runs the manifest flow:
    1. Start a local server on 127.0.0.1 and open github.com/settings/apps/new with the manifest from Global Constraints. Callback URLs: `<origin>/api/auth/callback` and `http://localhost:5173/api/auth/callback` (dev only).
    2. Exchange the returned code at `POST /app-manifests/{code}/conversions`.
    3. Write `.dev.vars` (dev) or pipe to `wrangler secret put` (prod), generating `SESSION_KEY` as 32 random bytes.
    4. Print the post-creation checklist: expiring tokens on, device flow on (dev only), install on the test org.
  - `get-app-user-token.mjs` runs the device flow for contract tests.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Owner step:** run `node scripts/setup-github-app.mjs --dev --url http://localhost:5173` and confirm the checklist.
- [ ] **Step 6: Commit** `feat(worker): GitHub App sign-in with PKCE, refresh, revoke-on-logout, setup script`.

### Task 9: `/api/gh/op` gateway proxy and request guards

**Files:** Create `worker/guards.ts`, `worker/proxy.ts`, `worker/headers.ts`; Modify `worker/index.ts`; Test `worker/proxy.test.ts`

**Interfaces:**
- Consumes: Task 4 `validateRequest`, `createExecutor`, `CATALOG`; Task 7 `unseal`.
- Produces:
  - `POST /api/gh/op` with body `OpRequest`. Response: 200 `OpResult`, or 401 `{ ok:false, error:{ code:'token_expired' } }` when the access cookie is past `exp` or GitHub returns 401.
  - `checkApiRequest(req: Request, env: Env): Response | null`
  - `withApiHeaders(res: Response): Response`
- Write limits: `WRITE_LIMITER` keyed by `sid`, `PROXY_LIMITER` keyed by `uid`, and the `WriteLimiter` with `minSpacingMs: 0`. A Worker isolate can't hold a queue across requests, so the 1,000 ms spacing is done by the app's client (Task 13) and the cap comes from the binding.
- Stream ops (`CATALOG[op].stream`):
  - A 2xx upstream body is piped through unparsed, with `X-RMD-Raw: 1`, and the app runs `decode`.
  - A non-2xx response is mapped from its status and headers alone.
  - Every other op runs the full executor.

- [ ] **Step 1: Write the failing tests**

```ts
test('every /api request (GET too) needs exact Origin, X-ReviewMD, and Sec-Fetch-Site same-origin when present', …);
test('rejects requests with duplicate cookie names', …400);
test('rejects non-JSON content type and bodies over 256 KiB', …);
test('never sends CORS headers; sets no-store, nosniff, default-src none sandbox, CORP same-origin, Content-Disposition attachment, Content-Type application/json; copies no upstream header', …);
test('stream op pipes the upstream body without reading it', …body is the same ReadableStream; X-RMD-Raw 1);
test('a client-supplied GraphQL document or unknown op is rejected', …400 invalid);
test('query param callback is never forwarded (JSONP)', …inspect upstream URL);
test('expired access cookie returns 401 token_expired without calling GitHub', …);
test('write over WRITE_LIMITER returns 429 write_cap', …);
test('error responses carry requestId and generic message, no upstream body', …);
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(worker): guarded PR-bound gateway proxy`.

## M1 — Sign-in (mode 1: your own key, the vault)

### Task 10: Vault crypto, unlock and storage

**Files:** Create `vault/src/crypto.ts`, `vault/src/store.ts`, `vault/src/prf.ts`, `vault/src/unlock.ts`, `vault/src/wallet.ts`; Test `vault/src/*.test.ts` (happy-dom + fake-indexeddb + Node WebCrypto)

**Interfaces:**
- Produces:
  - `createDataKey(): Promise<CryptoKey>`. The key is AES-GCM 256 and extractable only for wrapping.
  - `wrapDataKey(dataKey: CryptoKey, wrapping: CryptoKey): Promise<ArrayBuffer>` and `unwrapDataKey(wrapped: ArrayBuffer, wrapping: CryptoKey): Promise<CryptoKey>`. The unwrapped key is non-extractable.
  - `wrappingKeyFromPrf(prfOutput: ArrayBuffer, salt: Uint8Array): Promise<CryptoKey>`, using HKDF.
  - `wrappingKeyFromPassphrase(passphrase: string, salt: Uint8Array, iterations = 600_000): Promise<CryptoKey>`
  - `encryptToken(dataKey, token: string): Promise<Sealed>` and `decryptToken(dataKey, s: Sealed): Promise<string>`, where `Sealed = { iv: Uint8Array; ct: ArrayBuffer }` (12-byte random IV)
  - `OwnerKey = { owner: string; login: string; kind: 'fine-grained' | 'classic'; persisted: boolean }`
  - `PrfProvider = { isSupported(): Promise<boolean>; register(): Promise<{ credentialId: string; prfSalt: string }>; evaluate(credentialId: string, prfSalt: string): Promise<ArrayBuffer> }`
  - `createWebAuthnPrfProvider(): PrfProvider`
  - `VaultStore`, an IndexedDB database `reviewmd-vault`, with `getConfig()`, `setConfig(c: VaultConfig)`, `getUnlocked(): Promise<{ key: CryptoKey; until: number } | null>`, `setUnlocked(key, until)`, `clearUnlocked()`, `wipe()`.
  - `VaultConfig = { mode: 'passkey' | 'passphrase' | 'session'; wrappedDataKey?: ArrayBuffer; credentialId?: string; prfSalt?: string; passSalt?: string }`
  - `Wallet`:
    - `listOwners(): Promise<OwnerKey[]>`, `put(owner: string, k: { token: string; kind: 'fine-grained' | 'classic'; login: string }): Promise<void>`, `tokenFor(owner: string): Promise<string | null>`, `remove(owner)`, `wipe()`.
    - Classic tokens are memory-only unless `persistClassic` is set.
    - In session mode, everything stays in memory.
  - `UNLOCK_WINDOW_MS = 8 * 60 * 60 * 1000`

- [ ] **Step 1: Write the failing tests**

```ts
test('token encrypted under data key decrypts; wrong key fails', …);
test('passphrase wrapping uses PBKDF2-SHA256 600000 iterations and 16-byte salt', …spy on deriveKey params);
test('unlocked key expires after UNLOCK_WINDOW_MS and getUnlocked returns null', …fake clock);
test('wallet picks token by owner; classic token not persisted by default', …);
test('wipe removes config, unlocked key, and all tokens', …);
test('session mode never writes tokens to IndexedDB', …);
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(vault): token encryption, passkey/passphrase unlock, wallet`.

### Task 11: Vault gateway frame, message protocol and the app's vault client

**Files:** Create `shared/vault-protocol.ts`, `vault/src/gateway-frame.ts`, `src/gateway/vault-client.ts`; Test `shared/vault-protocol.test.ts`, `vault/src/gateway-frame.test.ts`, `test/e2e/vault-handshake.spec.ts`

**Interfaces:**
- Consumes: Task 4 `createExecutor` and `validateRequest`; Task 10 `Wallet` and `VaultStore`.
- Produces:
  - Protocol:
    - Window message `{ type: 'rmd-port', v: 2 }` (1 until R289, when an op began to name its account), carrying `port2`, sent from the app to the frame with targetOrigin `VAULT_ORIGIN`.
    - Port requests: `{ id: number; kind: 'op'; req: OpRequest } | { id; kind: 'status' } | { id; kind: 'openKeys'; owner?: string }`.
    - Port responses: `{ id; result: OpResult | VaultStatus }`.
    - Port events: `{ kind: 'event'; event: 'locked' | 'unlocked' | 'keysChanged' }`.
    - `VaultStatus = { locked: boolean; configured: boolean; owners: { owner: string; login: string; kind: 'fine-grained' | 'classic' }[] }`.
    - Validators `isVaultRequest(x)` and `isVaultResponse(x)`.
  - `createVaultGateway(o: { vaultOrigin: string; appOrigin: string; mount: HTMLElement }): Promise<VaultGateway>`
  - `VaultGateway extends Gateway { status(): Promise<VaultStatus>; openKeys(owner?: string): void; onEvent(cb: (e: 'locked' | 'unlocked' | 'keysChanged') => void): () => void }`
  - Frame rules:
    - The frame refuses to start when `window.top === window`.
    - It accepts exactly one port per load, only if `event.origin === APP_ORIGIN && event.source === window.parent`.
    - It sends `{ ok:false, error:{ code:'locked' } }` when no unlocked key exists.
    - Operations run through `createExecutor` with the wallet's token for `req.pr.owner`. A 401 maps to `unauthorized` with `owner`.
    - The frame listens on `BroadcastChannel('rmd-vault')` for `unlocked` and `keysChanged`.
  - The app accepts the vault's messages only from `event.origin === vaultOrigin && event.source === iframe.contentWindow`.
  - `openKeys` calls `window.open(`${vaultOrigin}/keys.html#owner=…`, 'rmd-keys', 'popup,width=520,height=680')`.

- [ ] **Step 1: Write the failing tests**

```ts
test('protocol validators reject unknown kinds, missing ids, oversized payloads (>512 KiB)', …);
test('frame refuses to run unframed', …);
test('frame ignores a second rmd-port message and ports from wrong origin/source', …);
test('locked vault answers op with error locked', …);
test('vault reports unauthorized with owner', …GitHub 401 → { code:'unauthorized', owner:'acme' });
// e2e (Chromium): app on :5173 embeds vault :5174; handshake succeeds; a page on another origin framing gateway.html gets nothing back.
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(vault): gateway frame and app vault client`.

### Task 12: Vault keys UI, token checks and spike S10

**Files:** Create `vault/src/keys-ui.ts`, `vault/src/validate-token.ts`, `vault/keys.html` content; Test `vault/src/validate-token.test.ts`, `test/e2e/vault-keys.spec.ts`

**Interfaces:**
- Consumes: Task 10, Task 11 (`BroadcastChannel('rmd-vault')` events).
- Produces:
  - `validateToken(token: string, pr: PrRef | null, fetch): Promise<{ ok: true; login: string; kind: 'fine-grained' | 'classic' } | { ok: false; reason: 'not_a_token' | 'classic_not_allowed' | 'rejected' | 'org_approval_pending' | 'no_access_to_pr' }>`. The kind comes from the prefix: `github_pat_` is fine-grained, `ghp_` is classic. Classic tokens are refused unless the advanced option is on.
  - `tokenTemplateUrl(o: { owner: string; repo?: string; commentOnly: boolean }): string` builds GitHub's pre-filled fine-grained token URL:
    - name "Review-MD", `target_name=owner`, `expires_in=30`;
    - `contents=write` and `pull_requests=write`, or for comment-only, `contents=read` and `pull_requests=write`.
  - UI: plain DOM, no framework. Screens:
    - first run: choose storage (Remember with passkey, the default; passphrase fallback, offered automatically when PRF is unsupported; this session only);
    - add a key for an owner, with template links;
    - list owners with login and kind, and remove;
    - Lock;
    - Sign out (wipe).
  - After unlocking, the UI broadcasts `unlocked`. It closes itself when it was opened by the app.

- [ ] **Step 1: Write the failing tests**

```ts
test('classic token refused unless advanced enabled', …);
test('org approval pending heuristic: 403 with message mentioning approval → org_approval_pending', …);
test('template url carries target_name, expires_in=30, contents and pull_requests permissions', …);
// e2e with CDP virtual authenticator (hasPrf: true): set up passkey, add key, lock, unlock with passkey → app sees 'unlocked'.
// e2e with virtual authenticator without PRF: falls back to passphrase setup.
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.**
- [ ] **Step 4: Spike S10.** Test passkey PRF manually on Windows Hello (Chrome and Edge) and with a security key, and check current platform support from primary sources. Record the results in `docs/spikes/2026-12-spike-results.md`.
- [ ] **Step 5: Run, expect PASS.** **Step 6: Commit** `feat(vault): keys UI with passkey or passphrase unlock`.

## M1 — The app

### Task 13: App shell, routing, sign-in page, gateway selection, theme

**Files:** Create `src/routes.ts`, `src/config.ts`, `src/auth/SignIn.tsx`, `src/auth/session.ts`, `src/gateway/worker-gateway.ts`, `src/gateway/use-gateway.ts`, `src/storage/recent-prs.ts`, `src/storage/prefs.ts`, `src/theme/theme.ts`; Modify `src/App.tsx`; Test the matching `*.test.ts(x)` files plus `test/e2e/sign-in.spec.ts`

**Interfaces:**
- Consumes: `Gateway` (Task 4), `/api/config` (Task 1), the `/api/auth/*` routes (Task 8), `VaultGateway` (Task 11).
- Produces:
  - `parsePrInput(s: string): PrRef | null` accepts `https://github.com/o/r/pull/n[/…][?…][#…]`, `github.com/o/r/pull/n` and `o/r#n`.
  - `routeFromHash(hash: string): { kind: 'home' } | { kind: 'pr'; pr: PrRef; file?: string }` and `hashForPr(pr: PrRef, file?: string): string`.
  - `createWorkerGateway(o?: { fetch?: typeof fetch; locks?: LockManager }): Gateway`. It POSTs to `/api/gh/op` with `X-ReviewMD: 1`. Every call holds the shared Web Lock `rmd-token`.
    - On 401 `token_expired` it takes the lock in exclusive mode, re-reads `/api/session`, refreshes only if `gen` is unchanged, and retries once.
    - On 409 it reports "your session may have been taken over" with a link to `https://github.com/settings/apps/authorizations`.
    - It refreshes ahead when less than 5 minutes remain.
  - `withWriteQueue(gw: Gateway, o: { onSlowDown(untilMs: number | null): void; limiter?: WriteLimiter; now?: () => number; sleep?: (ms: number) => Promise<void> }): Gateway`. It wraps both gateways.
    - Write ops (`CATALOG[op].write`) run one at a time through a client `WriteLimiter({ minSpacingMs: 1000, maxPerMinute: 20 })`. This is mode 2's spacing.
    - A write answered with `rate_limited` stays queued. The wrapper calls `onSlowDown(retryAt)`, waits `retryAfterSec` (60 s if absent), and retries. After 3 tries it returns the error and the composer keeps its text.
    - The banner reads "GitHub asked Review-MD to slow down; retrying at HH:MM".
  - `useGateway(): { mode: 'worker' | 'vault' | null; gateway: Gateway | null; signOut(): Promise<void> }`. The mode is stored in prefs, and the returned gateway is already wrapped by `withWriteQueue`.
  - `RecentPrs`: `list(userKey: string): PrRef[]`, `add(userKey, pr)`, `clear(userKey)`. Up to 20 entries.
  - `Theme = 'light' | 'dark' | 'system'`, `applyTheme(t: Theme): void`.

- [ ] **Step 1: Write the failing tests**

```ts
test.each(['https://github.com/a/b/pull/12/files', 'github.com/a/b/pull/12', 'a/b#12'])('parses %s', …);
test('rejects non-PR links and bad owners', …);
test('401 token_expired triggers one refresh then reauth', …second 401 after refresh → signed-out state, no loop);
test('concurrent calls during refresh wait (shared/exclusive lock) and are retried once', …);
test('writes are sent one at a time at least 1000ms apart', …fake clock, three writes);
test('write hitting rate_limited is queued, retried after retryAfterSec, and onSlowDown gets the retry time', …);
test('sign-in page hides "Sign in with GitHub" when /api/config githubApp false or /api fails', …);
test('sign out clears recent PRs and prefs for that user', …);
// e2e: choose "Your own key" → vault keys window → back to app signed in; choose GitHub → mock OAuth → signed in.
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(app): shell, routing, sign-in, gateway selection, theme`.

### Task 14: Mock GitHub, PR loading, file list, access and states

**Files:** Create `test/mock-github/fixtures.ts`, `test/mock-github/handlers.ts`, `test/mock-github/server.ts`, `src/pr/use-pull-request.ts`, `src/pr/states.ts`, `src/pr/FileList.tsx`, `src/pr/InstallBanner.tsx`; Modify `playwright.config.ts`; Test `src/pr/states.test.ts`, `src/pr/FileList.test.tsx`, `test/e2e/open-pr.spec.ts`

**Interfaces:**
- Consumes: the operations `getPullRequest`, `listPrFiles` and `getWriteAccess` (Task 4).
- Produces:
  - `handleMockGitHub(req: Request): Promise<Response>`, which implements every catalog operation (GraphQL is matched by the persisted query's operation name) plus `/login/oauth/*`, with fixtures for one PR that has:
    - `docs/guide.md` (CRLF), `docs/spec.md` (long one-line paragraphs, Mermaid, an alert, front matter, raw HTML), `docs/old.md` (removed) and `src/app.ts` (non-Markdown);
    - threads of every placement kind: a line thread, a multi-line thread, an anchored thread, a file-level thread with and without an anchor, an outdated thread, a resolved thread, the viewer's pending draft, a proposal (consistent and inconsistent) and a thread from a first-time contributor.
  - `server.ts` serves the handler on port 5199. Playwright uses `context.route('https://api.github.com/**')` (mode 1) and the server (mode 2, via `.dev.vars.e2e` with `GITHUB_API_ORIGIN` and `GITHUB_WEB_ORIGIN` pointing at it).
  - `prStates(info: PullRequestInfo, access: WriteAccess): { canComment: boolean; canResolve: boolean; canReview: boolean; reasons: string[] }`, implementing §7.16:
    - merged, closed, locked, archived, deleted head and draft PRs;
    - the app not installed in mode 2;
    - a fine-grained token on a public repo where the user is not a member.
  - `markdownFiles(files: PrFile[]): { openable: PrFile[]; removed: PrFile[]; other: PrFile[] }`

- [ ] **Step 1: Write the failing tests**

```ts
test('empty state when PR has no openable Markdown', …renders "This PR has no Markdown files to review" + lists other files);
test('removed .md listed but not openable; renamed shows new path', …);
test('app not installed on public repo → read-only with Install/Request banner using appSlug', …);
test('app not installed on private repo → PR does not open; page says the app must be installed first', …);
test('merged PR: canComment true, editing reasons include "merged"', …);
test('locked conversation: canComment false for non-collaborator', …);
// e2e: paste link → file list with comment counts → open spec.md
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(app): PR loading, file list, access states, mock GitHub`.

### Task 15: Source analysis and source map (the load half of splice saving)

**Files:** Create `src/doc/source.ts`, `src/doc/sourcemap.ts`; Test `src/doc/source.test.ts`, `src/doc/sourcemap.test.ts`, with fixtures in `test/corpus/markdown/` (add 20 or more real LLM-written docs, including hard-wrapped, CRLF, BOM, front matter, tables, nested lists, footnotes and alerts)

**Interfaces:**
- Produces:
  - `analyzeSource(text: string): SourceInfo`, where `SourceInfo = { text: string; bom: boolean; eol: 'lf' | 'crlf' | 'mixed' | 'cr'; lineStarts: number[]; lineCount: number }`. Lines are 1-indexed and split on `\n` only, matching GitHub's numbering.
  - `parseMdast(text: string): MdastRoot`, using remark-parse + remark-gfm + remark-frontmatter, the same plugins the renderer uses.
  - `buildSourceMap(info: SourceInfo, root: MdastRoot, doc: PmNode): SourceMap`
  - `SourceMap = { coarse: boolean; blocks: BlockRange[] }`
  - `BlockRange = { from: number; to: number; startLine: number; endLine: number; pmPos: number; pmSize: number; children?: BlockRange[] }`
  - `lineToPos(map: SourceMap, doc: PmNode, line: number): number | null`
  - `posToLine(map: SourceMap, pos: number): number | null`
  - `locateQuote(doc: PmNode, map: SourceMap, line: number, q: AnchorQuote): { from: number; to: number } | null`. It searches the quote on its line first, then within ±5 lines.
  - `coarse` is true when mdast root children do not map 1:1 to top-level ProseMirror nodes, and for `cr` files.

- [ ] **Step 1: Write the failing tests**

```ts
test('line numbers match GitHub for CRLF/BOM/mixed/CR', …CR-only → coarse true; CRLF line 7 maps to 7th \n-split line);
test('every corpus doc maps 1:1 or reports coarse; no block ranges overlap', …);
test('lineToPos/posToLine round-trip on block starts for every corpus doc', …);
test('list items and table rows get child ranges', …);
test('locateQuote finds quote on its line, falls back within ±5 lines, else null', …);
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(doc): source analysis and source map`.

### Task 16: Read-only renderer, sanitizer and parse guard

**Files:** Create `src/doc/renderer/editor.ts`, `src/doc/renderer/schema.ts`, `src/doc/renderer/nodes/{frontmatter,html-block,alert,mermaid,code}.ts`, `src/doc/sanitize.ts`, `src/doc/parse-guard.ts`, `src/doc/parse-worker.ts`, `src/doc/DocumentView.tsx`, `src/doc/SourceView.tsx`; Test `src/doc/sanitize.test.ts`, `src/doc/renderer/schema.test.ts`, `src/doc/parse-guard.test.ts`, `test/e2e/render.spec.ts`

**Interfaces:**
- Consumes: Task 15 `parseMdast` and `buildSourceMap`.
- Produces:
  - `MermaidRenderer = { render(host: HTMLElement, source: string, theme: 'light' | 'dark'): Promise<'rendered' | 'error' | 'over_limit' | 'timeout'> }`, defined here and implemented by Task 18's `MermaidFrames`. Until then, tests pass a stub.
  - `createReviewEditor(el: HTMLElement, o: { markdown: string; theme: 'light' | 'dark'; mermaid: MermaidRenderer }): Promise<ReviewEditor>`
  - `ReviewEditor = { view: EditorView; doc: PmNode; sourceMap: SourceMap; setDecorations(d: DecorationSet): void; destroy(): void }`. The editor is not editable in M1.
  - `isAllowedUrl(href: string, kind: 'link' | 'image'): boolean` allows http, https, mailto, relative paths, `#fragment` and Review-MD-created `blob:` (images only). It is used as the `validate` on every link and image attribute.
  - `sanitizeHtml(html: string): DocumentFragment`. Its config is frozen at module load: `USE_PROFILES: { html: true }`, `FORBID_ATTR: ['style', 'class', 'id']`, `FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select']`, `RETURN_DOM_FRAGMENT: true`, `SANITIZE_NAMED_PROPS: true`.
  - `guardParse(text: string): Promise<'ok' | 'too_large' | 'timeout'>`. Over 1,048,576 bytes it returns `too_large`. It parses in a Web Worker with a 2,000 ms timeout.
  - Nodes:
    - front matter, raw HTML blocks and math render as labeled chips (the HTML chip previews through `sanitizeHtml`);
    - alerts (`> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]`) render as styled callouts;
    - code highlighting builds DOM nodes (lowlight → hast → DOM nodes through `hast-util-to-dom`), never HTML strings;
    - Mermaid renders a placeholder handed to `o.mermaid.render`.
  - `SourceView`: read-only CodeMirror 6 with the Markdown language. Its `lineSeparator` is the file's EOL, and mixed-EOL files use default splitting and stay read-only. It has a gutter for earmarks.

- [ ] **Step 1: Write the failing tests**

```ts
test('javascript:, data:, vbscript: and protocol-relative URLs fail validation; relative and https pass', …);
test('sanitizeHtml strips script, on* handlers, style/class/id, forms; config cannot be changed at runtime', …);
test('guardParse: 1048577 bytes → too_large; pathological nesting → timeout', …);
test('code fence with hostile language name produces no HTML-string sinks', …spy on innerHTML setters);
// e2e: spec.md renders headings, table, alert callout, front-matter chip, raw-HTML chip, code highlighted; DOM contains no <script>.
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(doc): read-only renderer with URL validation, sanitizer, parse guard`.

### Task 17: Images

**Files:** Create `src/doc/images.ts`; Modify the renderer image node; Test `src/doc/images.test.ts`

**Interfaces:**
- Consumes: the operations `resolvePath`, `getImageBlob` and `renderMarkdown` (Task 4).
- Produces:
  - `resolveImagePath(docPath: string, src: string): string | null`. It resolves relative to the document's folder, clamps to the repo root (null if the path escapes) and strips query and fragment.
  - `sniffRaster(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null`
  - `svgToDataUrl(svg: string): string | null`, using a separate DOMPurify instance with `USE_PROFILES: { svg: true, svgFilters: true }`.
  - `camoMap(renderedHtml: string): Map<string, string>`, mapping `data-canonical-src` to the camo `src`. It accepts only `https://camo.githubusercontent.com/` values.
  - `ImageLoader`: `constructor(gw: Gateway, pr: PrRef, headOid: string, docPath: string)`, `load(src: string): Promise<{ kind: 'blob' | 'data' | 'camo'; url: string } | { kind: 'placeholder'; href: string | null }>`. It caps at 200 per document and 10 MB per image, caches by blob SHA, and creates `blob:` URLs only for sniffed raster types with an explicit MIME type.

- [ ] **Step 1: Write the failing tests**

```ts
test('../../../etc and absolute-escape paths resolve to null; ./img/a.png resolves under doc folder', …);
test('sniffRaster recognizes magic bytes and rejects SVG/HTML disguised as .png', …);
test('svgToDataUrl strips script and event handlers', …);
test('camoMap ignores non-camo src values', …);
test('201st image becomes placeholder', …);
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(doc): safe image loading`.

### Task 18: Mermaid sandbox and spike S8

**Files:** Create `sandbox/mermaid-sandbox.ts`, `public/sandbox/mermaid.html`, `scripts/build-sandbox.mjs`, `src/mermaid/frame-manager.ts`; Test `src/mermaid/frame-manager.test.ts`, `test/e2e/mermaid.spec.ts`

**Interfaces:**
- Produces:
  - Sandbox page:
    - It refuses to run when `window.parent === window`.
    - It accepts one `MessagePort` (window message `{ type: 'rmd-mermaid-port', v: 1 }`). Over it, it receives `{ id: number; type: 'render'; source: string; theme: 'light' | 'dark' }` with `source` up to 50,000 characters, and replies `{ id; type: 'rendered'; height: number } | { id; type: 'error'; message: string }`.
    - It draws the SVG in its own document and never sends SVG out.
    - Mermaid is initialized once with `securityLevel: 'strict'`, `startOnLoad: false`, and `secure` extended with `themeCSS`, `themeVariables`, `fontFamily`, `dompurifyConfig` and `htmlLabels`.
    - Its `_headers` rule: `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src {{APP_ORIGIN}}/sandbox/; style-src 'unsafe-inline'; img-src data:; font-src {{APP_ORIGIN}}/sandbox/; connect-src 'none'; frame-ancestors {{APP_ORIGIN}}` (adjusted by the S8 result if needed).
  - `class MermaidFrames implements MermaidRenderer` (Task 16): `constructor(o: { sandboxUrl: string; maxDiagrams: 50; timeoutMs: 10_000 })`, `render(host, source, theme)`, `disposeAll(): void`.
    - One fresh `<iframe sandbox="allow-scripts" tabindex="-1" inert>` per diagram, created when it scrolls near the viewport.
    - The port is transferred on the first load only; a frame that fires `load` twice is removed.
    - Frames are never reused across documents.
    - A frame that has not answered within `timeoutMs` is removed.
    - Window `message` events from frames are ignored.

- [ ] **Step 1: Write the failing tests**

```ts
test('51st diagram returns over_limit and shows source with a render button', …);
test('frame that loads twice is removed', …);
test('no response within timeout → timeout and frame removed', …fake timers);
// e2e: diagram renders; frame has sandbox="allow-scripts" only; opening /sandbox/mermaid.html top-level does nothing;
// a diagram with a known Mermaid advisory PoC (test/corpus/xss/mermaid-*.mmd) cannot touch parent (window.parent access throws / no message accepted).
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.**
- [ ] **Step 4: Spike S8.** With `npm run build && npx vite preview`, check that the sandbox's `script-src` with an explicit origin works inside the opaque origin, and whether a Mermaid infinite loop in a frame freezes the main tab (Chrome, Firefox, Safari if available). Record the results in the spike results file and adjust the CSP template if needed.
- [ ] **Step 5: Run, expect PASS.** **Step 6: Commit** `feat(mermaid): opaque-origin sandbox renderer`.

### Task 19: Thread model and placement

**Files:** Create `src/review/threads.ts`; Test `src/review/threads.test.ts`

**Interfaces:**
- Consumes: `Thread` and `Comment` from `shared/gateway/types.ts` (Task 4), `parseReviewMdMeta` (Task 6), `LineIndex` (Task 5).
- Produces:

```ts
export type Placement =
  | { kind: 'line'; thread: Thread; startLine: number; endLine: number }
  | { kind: 'anchored'; thread: Thread; line: number; quote: AnchorQuote }
  | { kind: 'proposal'; thread: Thread; meta: ProposalMeta; consistent: boolean; collapsed: boolean }
  | { kind: 'file'; thread: Thread }
  | { kind: 'outdated'; thread: Thread };
export function placeThreads(threads: Thread[], ctx: { path: string; lineCount: number }): Placement[];
export function isLowTrust(association: string): boolean;   // NONE, FIRST_TIMER, FIRST_TIME_CONTRIBUTOR
```

- Metadata is read only from `comments[0]`.
- A proposal is `collapsed` when its first author `isLowTrust`.
- A thread whose `line` is null or outside `1..lineCount` is outdated.

- [ ] **Step 1: Write the failing tests**

```ts
test('metadata in a reply (not first comment) is ignored', …kind 'line' or 'file', not 'anchored');
test('anchored metadata with mismatched path → plain file placement', …);
test('outdated when line null or beyond lineCount', …);
test('first-time contributor proposal is collapsed', …);
test('pending comments keep state PENDING for draft styling', …);
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(review): thread model and placement`.

### Task 20: Margin, earmarks and highlights

**Files:** Create `src/review/layout.ts`, `src/review/earmarks.ts`, `src/review/Margin.tsx`, `src/review/ThreadCard.tsx`; Modify `DocumentView.tsx` and `SourceView.tsx`; Test `src/review/layout.test.ts`, `src/review/earmarks.test.ts`, `test/e2e/margin.spec.ts`

**Interfaces:**
- Consumes: `Placement` (Task 19), `SourceMap`, `lineToPos`, `locateQuote` (Task 15), `ReviewEditor.setDecorations` (Task 16).
- Produces:
  - `layoutCards(items: { id: string; desiredTop: number; height: number }[], gap = 8): { id: string; top: number }[]`. It keeps order and pushes cards down to avoid overlap.
  - `buildDecorations(placements: Placement[], ctx: { doc: PmNode; map: SourceMap; showResolved: boolean }): DecorationSet`:
    - **Earmarks:** widget decorations at the start of each line. Kinds: `filled` (submitted), `outlined` (drafts), `grey` (outdated), each with an icon and an `aria-label`. A count badge appears when there is more than one thread.
    - **Highlights:** inline decorations with class `rmd-hl`. Anchored threads highlight their quote range. Line threads highlight their whole line range.
  - `buildGutterMarkers(placements, showResolved): RangeSet<GutterMarker>` for SourceView.
  - `Margin`: the cards live in the same scroll container. `desiredTop` comes from `coordsAtPos` (rendered) or `lineBlockAt` (source). It re-lays out on doc change, ResizeObserver callbacks, image loads and `document.fonts.ready`, batched with `requestAnimationFrame`.
  - The **File comments** group sits at the top of the document (with its own earmark), the **Outdated** group at the top of the margin.
  - Clicking a card highlights and scrolls to its text; clicking highlighted text focuses its card. `n` and `p` move between threads.
  - `ThreadCard` renders `bodyHtml` only through `sanitizeHtml` (Task 16). It writes logins, associations and paths as text. It shows the author's association, and "edited by X" when `editor` is set and differs from the author.
  - **Show resolved** hides resolved cards, earmarks and highlights.

- [ ] **Step 1: Write the failing tests**

```ts
test('layoutCards keeps order and never overlaps', …property test with random heights);
test('many threads on one long line stack and show count', …10 threads on line 12 → one earmark count 10, cards stacked);
test('resolved hidden → no earmark/highlight for resolved threads', …);
test('earmarks expose aria-labels and differ by more than color', …);
test('card shows "edited by X" only when the editor is not the author', …);
// e2e: scroll document; each card's top stays within 4px of its anchor's top (or stacked below previous); works in Source view too.
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(review): aligned margin, earmarks, highlights`.

### Task 21: Composing comments, pending review, replies and @mentions

**Files:** Create `src/review/drafts.ts`, `src/review/Composer.tsx`, `src/review/mentions.ts`; Test `src/review/drafts.test.ts`, `src/review/mentions.test.ts`, `test/e2e/comment.spec.ts`

**Interfaces:**
- Consumes: the operations `getPendingReview`, `createPendingReview`, `addDraftThread`, `replyToThread`, `updateDraft`, `deleteDraft` and `searchMentionable` (Task 4); `LineIndex` (Task 5); `encodeAnchorComment` (Task 6); `posToLine` (Task 15). It also reads the spike results for S1, S2 and S3 in `docs/spikes/2026-12-spike-results.md`.
- Produces:
  - `ensurePendingReview(gw: Gateway, pr: PrRef, viewedHeadOid: string): Promise<{ reviewId: string; adopted: boolean }>`. It adopts the viewer's existing PENDING review, otherwise creates one against `viewedHeadOid`. A `conflict` means re-query once.
  - `startComment(gw, pr, c: { path: string; blobSha: string; startLine: number; endLine: number; quote: AnchorQuote; body: string; lineIndex: LineIndex; reviewId: string }): Promise<OpResult<'addDraftThread'>>`:
    - When `lineIndex.sameHunk(startLine, endLine)`, it creates a LINE thread (RIGHT side) carrying an anchor without a visible quote.
    - Otherwise it creates a FILE thread with `encodeAnchorComment(body, meta, { visibleQuote: true })`.
    - A null thread (`invalid`) keeps the text in the composer and shows "GitHub didn't accept this spot; posted as a file comment instead?", which retries as FILE when confirmed.
  - `replyHint(hasPending: boolean): string`. With a pending review it returns "Your reply will be sent with your review" (or whatever S1 shows), otherwise "Replies post right away".
  - `mentionCandidates(o: { participants: string[]; assignable: string[]; query: string; limit?: number }): string[]`. `participants` is `PullRequestInfo.participants`. Participants come first, then assignable users. It is case-insensitive and de-duplicated, with a limit of 8.
  - The composer opens from a text selection (a floating Comment button) or an earmark-gutter click. `@` opens the autocomplete. A note reads "People you mention are notified when you submit your review" while a review is pending.

- [ ] **Step 1: Write the failing tests**

```ts
test('selection inside one hunk → LINE thread with anchor and no visible quote', …);
test('selection outside hunks or across hunks → FILE thread with visible quote and anchor', …);
test('adopts existing pending review instead of creating one', …);
test('null thread keeps draft text and offers file-comment retry', …);
test('mentionCandidates orders participants before assignable, case-insensitive, max 8', …);
// e2e: select text in spec.md → Comment → draft appears with outlined earmark → edit the draft, then delete it
//      → reply to existing thread shows S1 hint.
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(review): commenting with anchors, pending review, replies, mentions`.

### Task 22: Resolve, submit review and discard

**Files:** Create `src/review/submit-rules.ts`, `src/review/SubmitPanel.tsx`; Modify `ThreadCard.tsx`; Test `src/review/submit-rules.test.ts`, `test/e2e/submit.spec.ts`

**Interfaces:**
- Consumes: the operations `resolveThread`, `unresolveThread`, `submitReview`, `discardReview`, `getPullRequest` and `listPrFiles` (Task 4); `markdownFiles` and `prStates` (Task 14); `guardParse`/coarse results per file (Tasks 15–16).
- Produces:
  - `canSubmit(s: { event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'; summary: string; draftCount: number; viewerDidAuthor: boolean; headMoved: boolean; newCommitsSeen: boolean; unreviewed: string[]; acknowledged: boolean }): { ok: true } | { ok: false; reason: string }`:
    - The author may only use COMMENT.
    - REQUEST_CHANGES needs a non-empty summary.
    - COMMENT needs a summary or at least one draft.
    - APPROVE and REQUEST_CHANGES are blocked while `headMoved && !newCommitsSeen`.
    - APPROVE with a non-empty `unreviewed` list needs `acknowledged`.
  - `unreviewedFiles(files: PrFile[], perFile: Map<string, 'ok' | 'coarse' | 'too_large' | 'binary' | 'no_patch'>): string[]` lists non-Markdown files, plus Markdown files that are binary, too large, coarse or have no patch. It also lists any Markdown file the user never opened, since the user has not reviewed it here.
  - The Submit panel re-reads `getPullRequest` before sending and passes `expectedHeadOid`. On `head_moved` it shows the new commits (author, message, files) and requires "I've seen these" before Approve or Request changes.
  - **Discard review** asks for confirmation, then calls `discardReview`.
  - The Resolve and Unresolve buttons appear only when `viewerCanResolve` / `viewerCanUnresolve`. Otherwise a note explains that only the author and people with write access can resolve.

- [ ] **Step 1: Write the failing tests**

```ts
test.each(CASES)('canSubmit %s', …covers every rule above);
test('unreviewedFiles lists src/app.ts and coarse md files', …);
// e2e: head moves between load and submit → Approve blocked until new commits acknowledged;
// PR with src/app.ts → Approve requires ticking "Approving also approves 1 file you have not reviewed here".
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(review): resolve, safe submit, discard`.

### Task 23: Live updates

**Files:** Create `src/live/poller.ts`; Modify `use-pull-request.ts`; Test `src/live/poller.test.ts`

**Interfaces:**
- Consumes: the `pollPr` operation and `PollDigest` (Task 4).
- Produces: `startSharedPoller(o: { key: string; intervalMs?: number; idleMs?: number; tick(): Promise<OpResult<'pollPr'>>; onDigest(d: PollDigest): void; isIdle?: () => boolean }): () => void`:
  - One leader per `key` across tabs, chosen by `navigator.locks.request('rmd-poll:'+key, …)`. The leader ticks every 30,000 ms while the document is visible and the user is not idle (600,000 ms), and broadcasts results on `BroadcastChannel('rmd-poll:'+key)`.
  - On `rate_limited` it waits `retryAfterSec`, or doubles the interval up to 5 minutes.
  - A changed digest triggers a full `listThreads`. A changed `headOid` shows the "This PR has new commits" banner.

- [ ] **Step 1: Write the failing tests**

```ts
test('only one tab ticks; followers receive broadcasts', …two pollers same key);
test('stops after 600000ms idle and resumes on focus', …fake timers);
test('poller backs off on rate_limited', …retryAfterSec honored; else doubling capped at 300000);
test('head change emits headMoved once', …);
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run, expect PASS.** **Step 5: Commit** `feat(live): shared poller with idle stop and back-off`.

### Task 24: Security corpus, CSP checks and Trusted Types (report-only)

**Files:** Create `test/corpus/xss/` (DOMPurify test vectors, Mermaid advisory PoCs, ProseMirror paste cases, `javascript:`/`data:`/SVG URLs, DOM-clobbering inputs, hostile code-fence languages, bidi and entity-encoded controls in titles and paths), `test/e2e/xss-corpus.spec.ts`, and a CSP report endpoint `POST /api/csp-report` (it counts and drops reports, logging no bodies); Modify `public/_headers.template` to add `Content-Security-Policy-Report-Only` with `require-trusted-types-for 'script'; trusted-types reviewmd-html dompurify ProseMirrorClipboard; report-to csp`.

**Interfaces:**
- Consumes: the renderer (Task 16), images (Task 17), Mermaid (Task 18), margin and comment HTML (Tasks 20–21), the mock GitHub fixtures (Task 14).

- [ ] **Step 1: Write the failing test.** For each corpus file, put it into a mock PR (as a document, a comment `body_html`, a PR title or a file path). Open it under `npm run build && vite preview` with the production headers and assert:
  - no `window.__xss` flag gets set;
  - no dialog opens;
  - no request leaves for a non-allow-listed origin (`page.on('request')`);
  - no CSP enforce-mode violations.
- [ ] **Step 2: Run, expect FAIL** (the corpus is not wired yet). **Step 3: Wire up the corpus and fix any finding in the owning module.** **Step 4: Run, expect PASS**, and also run `node scripts/check-deploy.mjs --local` against the preview. **Step 5: Commit** `test(security): XSS corpus under production CSP, Trusted Types report-only`.

### Task 25: End-to-end M1 flow, preview deploy and M1 review

**Files:** Create `test/e2e/m1-flow.spec.ts`; Modify `README.md` (self-hosting: two Workers, secrets, `workers.dev` warning, setup script) and `SECURITY.md` (accepted risks, §9.3)

- [ ] **Step 1: Write the e2e test.** In both sign-in modes:
  1. Sign in and paste the PR link.
  2. Switch files; read spec.md with its diagram and images.
  3. Comment inside and outside the PR's changed lines; reply; @mention.
  4. Resolve and unresolve; toggle Show resolved.
  5. Submit an Approve with the unreviewed-files acknowledgement.
  6. Switch theme light → dark → system; diagrams re-render in the new theme.
  7. Run an axe check (`@axe-core/playwright`, dev dependency) on the PR page in both themes, and tab through every control.
  8. Sign out; check that local data is cleared.

  Expected: no serious or critical axe violations, highlight contrast passes, and every control is reachable by keyboard (§7.17).
- [ ] **Step 2: Run** `npm run test:e2e`. Expected: PASS on Chromium; Firefox and WebKit pass every spec except the PRF one.
- [ ] **Step 3: Owner step, preview deploy:**
  1. `npx wrangler login` (the owner's account).
  2. `REVIEWMD_APP_ORIGIN=https://reviewmd.<acct>.workers.dev REVIEWMD_VAULT_ORIGIN=https://reviewmd-vault.<acct>.workers.dev npm run deploy`.
  3. `node scripts/setup-github-app.mjs --prod --url https://reviewmd.<acct>.workers.dev`.
  4. `node scripts/check-deploy.mjs --app https://reviewmd.<acct>.workers.dev --vault https://reviewmd-vault.<acct>.workers.dev`.

  Expected: no failures. Measure the Worker CPU time for `listThreads` on the 100-thread fixture. If p99 is above 8 ms, record it as an M2 task to stream heavy operations.
- [ ] **Step 4: M1 review.** Run a whole-branch review by fresh-context reviewers (correctness, plus a security reviewer briefed with §9). Fix the findings or record them in SECURITY.md.
- [ ] **Step 5: Commit** `test: M1 end-to-end flow; docs: self-hosting and security notes`.
