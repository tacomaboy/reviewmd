# Review-MD M1: every ruling and deferred minor

Copied in order from the subagent-driven development ledger for the plan `docs/superpowers/plans/2026-12-02-reviewmd-m0-m1-review-tool.md` (branch `m0-m1-review-tool`), before that ledger is deleted. Each ruling says what was decided, why, and what it costs if it was wrong. The lists are complete.

## Rulings I made (60)

1. Ruling: Task 1 Step 1 done by the controller during setup (git init, docs commit 7d98605 on main, `gh repo create tacomaboy/reviewmd --private`, pushed main) — the workspace needs a repo before SDD scripts run — cost if wrong: none.
2. Ruling: no worktree; feature branch `m0-m1-review-tool` in place — fresh repo with no other work to protect, and the CLI subagents need one stable WorkDir — cost if wrong: none, main stays docs-only.
3. Ruling: repo-local git identity `Jason <7318563+tacomaboy@users.noreply.github.com>` (same as the owner's other repos), `core.autocrlf=false`, `.gitattributes` `* text=auto eol=lf` with `test/corpus/**` and `test/mock-github/fixtures/**` as `-text` — system autocrlf=true would rewrite CRLF/BOM fixtures (Review Focus 1) — cost if wrong: re-normalize.
4. Ruling: implementer and reviewer seats run as CLI agents via Smart Context `claude-sc.ps1` (owner's CLAUDE.md, 2026-11-21), in background, one at a time; routine small tasks go to the in-process `ollama-coder` agent first (owner's tiering). claude-sc has no resume, so fix rounds dispatch a fresh fix agent with the findings file + report file (stands in for "resume the implementer") — cost if wrong: some re-reading per fix round.
5. Ruling: Workflow (ultracode) is used for the final whole-branch review fan-out, not per-task seats — per-task seats must be sequential and go through Smart Context per CLAUDE.md — cost if wrong: final review not visible in Smart Context data.
6. Ruling: Task 3 runs after Task 8 — it calls Task 4's executor, its S3 App rows need Task 8's scripts, and the owner's checklist is then complete in one go — cost if wrong: none. If the owner's secrets are not in place by then, Task 3 writes the harness + seed script and the contract RUN is deferred (must happen before Task 21, which reads S1/S2).
7.   Ruling: first preview deploy to workers.dev (two Workers: reviewmd + reviewmd-vault, `npm run deploy` with REVIEWMD_APP_ORIGIN/REVIEWMD_VAULT_ORIGIN) right after Task 22 — the first point where the whole review loop works (sign in, open PR, rendered docs, comments in the margin, comment/reply/resolve/submit). Then run check-deploy against it, and redeploy after Tasks 24 and 25. Wrangler is already logged in (OAuth, account e4f5c071…). "Your own key" works without setup; "Sign in with GitHub" needs the owner to run `node scripts/setup-github-app.mjs --prod --url <app origin>` once (browser). Until Task 24's XSS corpus lands, the preview is for the owner's own testing with test-org PRs only — cost if wrong: the owner waits for Task 22 instead of seeing a read-only preview after Task 20.
8. Ruling: Task 16 fix round 1 runs on Opus (fresh CLI implementer; CLI agents can't be resumed) rather than Sonnet — it redesigns the Worker protocol and the sanitizer's link pass, security-critical — cost if wrong: higher spend for one round.
9. Task 16: Ruling: form named-control clobbering of sanitize.ts's text walk (reverify5 text-check newIssues[0], H1–H6: `<form><input name="nodeType">` etc. make a preview read "Do merge" where GitHub shows "Do not merge") — real and load-bearing: Task 17 is the next renderer task and ships before the preview deploy, Task 24 owns the DOM-clobbering corpus. Task 17's dispatch carries the fix (walk the inert body with a TreeWalker; read node properties through getters cached from Node/Element/CharacterData prototypes, as DOMPurify does) with H1–H6 as unit tests and e2e inputs; Task 24's corpus includes them — cost if wrong: Task 17's diff grows by a small sanitizer change its reviewer must also check.
10. Task 16: Ruling: e2e late long-animation-frame delivery (Chromium 159 delivers a CJK fence's LoAF 1.9–2.9 s after the frame; the 14,000-cell test failed 1 in 3 after the 780 KB fence) — load-bearing: every later task runs the e2e. Task 17's dispatch carries the smallest fix (resetLongest sets window.__resetAt; the longtask and LoAF observers ignore entries that start before it; a phase's own late frame is still caught by record()'s now − last-beat term) — cost if wrong: a test-only change in Task 17's diff.
11. Task 16: Ruling: Task 24's plan text names `trusted-types reviewmd-html dompurify ProseMirrorClipboard`; the served list is the parse Worker's `reviewmd-worker` and the sanitizer's `reviewmd-inert` (plus whatever DOMPurify/ProseMirror really create) and nothing creates `reviewmd-html`. Task 24's dispatch uses the real list, and carries reverify5 hardening newIssues[2] (inertDocument hands importers a live inert Document; lint guard gaps incl. computed `policy['createHTML']` access, re-review 5) — cost if wrong: Task 24 re-derives the list from the headers file.
12. Task 16: parked — `.rmd-code` CSS slow path: the 400 KB then the 780 KB single-line CJK fence in one page is one 69 s layout (fresh 3.6 s; GitHub-like CSS 3.6 s; gone with `.rmd-code{background:none}` or `overflow-x:visible`), and openLaidOutOnce has no absolute ceiling — Ruling: real, ReviewMD's own CSS (not R108(c)), needs two hostile files opened in sequence; nothing downstream builds on it; MUST FIX before merge in the final review's fix wave (match GitHub's pre/code rules, ceiling at 2× the GitHub-like cost, a two-file e2e).
13. Task 16: parked — footnote dedup keys on mdast's identifier, which folds dotless ı to i (cmark-gfm keeps them apart): a footnote GitHub draws is silently dropped (round-5 regression) — Ruling: real, rare (Turkish labels), MUST FIX before merge: key the winner map, references and callsIn on a cmark-compatible fold of the raw label.
14. Task 16: parked — `a[^ x]` / `a[^x ]` calls (GitHub trims call labels, cmark-gfm#237) leave no reference, so R119 drops the definition — Ruling: real, rare, MUST FIX before merge: fail-safe scan of text-node source slices, as the image scan does.
15. Task 16: parked — ordinary files lose Source-view syntax because longestRun counts fenced-code and HTML-block lines (110-row table, 300-line JSON fence, all-contributors table; 2 of 639 real files) — Ruling: real UX degradation, fail-safe (plain source, nothing hidden); fix in the final review (skip fence/HTML-block lines in the run check, bound them through the nesting check).
16. Task 16: parked — the Source token count skips HTML overlay mounts (tree.iterate never enters them; CodeMirror highlights them): first Source 0.64–0.81 s at 2,160 px, 1.1–2.1 s only at 50%/25% browser zoom — Ruling: real; under the bar at 100% zoom; fix in the final review (count overlay nodes or highlightTree ranges per line).
17. Task 16: parked — R127's "a slow Source answer may not cost the file its highlighting" holds only in the Worker; the page's extras timer is unchanged, so hostile inputs (lone-CR nesting, indented lines under 3,990-deep lists, shell `\n#"$(\n` 14–40× over estimate) lose highlighting — Ruling: real, hostile-only, fail-safe (plain code), main thread unaffected; fix in the final review (separate page timer for highlight; CR-aware nesting work; indented-line cost; shell as slow grammar).
18. Task 16: parked — inline-around-block previews (`<span><div>`×28, 698 B) crash chrome-headless-shell 159 under the depth cap (LAYOUT_LEVELS weights only ruby/details) — Ruling: real in the e2e browser (stable 158 rendered the ruby case at 200); fix in the final review (weight block-in-inline ≥ 5 levels or cap it) after re-checking on stable Chrome/Edge.
19. Task 17: Ruling: images in HTML previews (`<img src>`, `<picture>`/`<source srcset media>`) are in Task 17's scope, through the same ImageLoader and 200 cap — Task 16's sanitizer strips them with "images are Task 17's", the spec's §7.12 covers all images, and README logos are almost always raw HTML — cost if wrong: a larger Task 17.
20. Task 17: Ruling: image addresses are only loader results (sniffed-raster `blob:`, `svgToDataUrl` `data:`, camo https); camoMap is a linear scan or parse5 tokenizer (no page DOM parse, lint); SVG size cap and raster pixel cap measured (500 ms sanitize, 2× crash margin); lazy loading with ≤ 4 fetches in flight; no new Trusted Types policy name without a test; weights exact — why: R96/R108/R110/R111/R120 bind the new main-thread work on untrusted bytes — cost if wrong: caps tighter or looser than needed, revisited in the final review.
21. Rename to Review-MD (user request 2026-12-10; commit 294b628 on top of c1fc855; not an SDD task): display name, page titles, README/docs, user-agent `Review-MD/<version>`, package name `review-md`, Worker names `review-md` / `review-md-vault` (nothing deployed yet). Ruling: left unchanged on purpose — the `X-ReviewMD` request header, `reviewmd:anchor`/`reviewmd:proposal` comment markers (already-posted GitHub comments), HKDF/key-wrap labels and the vault's IndexedDB name (saved keys), Trusted Types policy names, `REVIEWMD_APP_ORIGIN`/`REVIEWMD_VAULT_ORIGIN` settings, code identifiers (`parseReviewMdMeta`…), spec/plan file names, the GitHub repo address `tacomaboy/reviewmd` — cost if wrong: a later pass renames them, with a data/format break for the first three groups. The Task 17 stash still applies cleanly on 294b628 (`git apply --check --3way`). On-disk folder `ReviewMD` and the repo name are the user's to rename. npm test 1,630/1,630, typecheck/lint/build clean; e2e run started after the rename.
22. 2026-12-12 RESUME Task 17 (user: use the ensemble MCP as orchestrator). Stash popped onto 294b628 (WIP green: src/doc vitest 718/718, typecheck, lint). Ruling: Task 17 runs as Codex slices through ensemble (router's pick; saves Claude tokens), each ≤ ~15 min because ensemble kills jobs at 20 min; Codex never commits (controller commits) and does not run the full e2e (controller runs it, ~9 min) — cost if wrong: more slices / a re-dispatch on claude opus. Resume brief: task-17-resume.md; running checklist: task-17-notes.md. Slice 1 = job j_mxko0go5128bf19a.
23. Task 18 slice 3 partial (codex j_mxktjyhx08f76c54): vault-message isolation test + mermaid e2e (sandbox opaque/no workers, direct open, watchdog, 51st) good; Codex DECLINED to write the advisory PoC corpus; it forced channel 'chromium' file-wide, which cannot launch here (Windows blocks Playwright's unsigned full chrome.exe: spawn UNKNOWN / Permission denied; headless shell, installed Chrome 158 and Edge 159 launch). Controller run: 149 passed, 4 failed + 3 did not run (all launch errors). Ruling: regular mermaid tests on the default headless shell; S8 in an opt-in describe (RMD_S8=1) on channel 'chrome' (real Chrome, temp profile) — cost if wrong: S8 numbers are Chrome-stable, not Chromium-tip. Slice 4 = claude sonnet j_mxkuafdt9fdac7a9 (corpus + corpus e2e + channel + S8 run + README).
24. Task 18 Ruling: `theme` stays out of `secure` — the brief fixes the list (Mermaid defaults + 5 keys); an author's theme choice is cosmetic and matches GitHub — cost if wrong: an author-chosen theme may contrast poorly with the page.
25. Task 18 Ruling: the dev server's missing sandbox CSP is pre-existing — dev applies no deploy headers to anything (test/e2e/built-app.ts:7) — deferred; cost if wrong: a local dev session runs Mermaid without network limits.
26. Task 18: Ruling: F4 pre-check replaced by a runtime time budget (750 ms) on dayjs add/format in the sandbox — controller measured 3 more bypasses (keyword-named task, front matter `--- `, 300 one-day tasks under `dateFormat YYYY`/`excludes 2020` = 785 ms from 4.7 KB; a sound per-task text bound would refuse ordinary charts) — cost if wrong: slow work that does not touch dayjs escapes the budget; the 10 s watchdog still removes it in Chrome. dayjs 1.11.23 pinned as a direct dependency (same copy Mermaid bundles).
27. Task 18: Ruling: D3 tick generation (Codex out-of-scope note) is folded into F4 — controller measured `tickInterval 100000hour` over 1000 years = 15,508 ms from ~100 chars, no excludes, no dayjs; same defect class as F4 — fix: the budget checkpoints every Date.prototype setter in the frame as well as dayjs add/format/parse, charging only date work plus short gaps — cost if wrong: a slow loop that mutates no Date escapes; the 10 s watchdog removes it in Chrome.
28. Task 18: Ruling: Codex's "gap >= 5 ms is never charged" — accepted residual: round 4 makes Date reads (valueOf/getTime/getters) checkpoints too, so every Gantt phase that touches dates is charged; what is left is synchronous stretches of >= 5 ms with no date access, bounded by Mermaid's linear non-date work; backstop is the 10 s watchdog and out-of-process frames — cost if wrong: an in-process browser can still stall on such a stretch.
29. Task 18: Ruling: fix round 5 done by the controller — a test-only change in the positive control whose proof is a mutation run, which the blind implementer cannot run — cost if wrong: the round 5 re-review catches it.
30. Task 18: parked — F4.4 coarse-clock accounting (codex, Important): the clock step is learned only from readings inside one call, so when a coarse clock ticks only between calls every gap is dropped. Controller measured with a simulated clock and budget 250 ms: 16 ms clock, calls 4 ms apart → never trips with 0% of time inside date calls, 642 ms at 1%, 4,240 ms at 0.1%; 100 ms clock at 1% → 602 ms; fine 0.1 ms clock → 252 ms (correct). — Ruling: real, deferred to the final review's fix wave; affects only browsers that coarsen performance.now() (Firefox resist-fingerprinting, Tor) AND run the sandboxed frame on the app's thread; nothing in Tasks 19-25 builds on it. Proposed fix: learn the step from every pair of consecutive readings (gaps and insides), ignoring differences over 100 ms, plus a unit test where ticks fall only between calls — cost if wrong: on those browsers a hostile Gantt chart can freeze a reviewer's tab for seconds.
31. Task 21: parked — posAtDOM preceding-sibling walk per selection change — Ruling: linear, tiny constant, once per change; revisit at the final scale run.
32. Task 21: parked — KnownIds.comments write-only — Ruling: remove in the final cleanup.
33. Task 22 part B codex j_mxlglremf903765c FAILED: Codex usage limit (resets 02:02), no edits made. Ruling: move part B to claude opus via ensemble (no command access; controller runs tests) — waiting ~95 min stalls the plan — cost if wrong: one model switch for the fix loop.
34. Ruling: check-deploy --local (needs servers on 4173/4174 that no script starts) is replaced by check-deploy against the live preview right after Task 24's redeploy — it asserts the same headers on real Cloudflare — cost if wrong: a header regression is caught after deploy rather than before (preview only, no users).
35.   Ruling: real, pre-existing, safe failure mode (Source view), rare (docs about HTML entities) — MUST FIX in the final review's fix wave (coversText should compare after the same whitespace normalization the renderer applies to decoded line-ending references), with a drops.test.ts case — cost if wrong: such documents stay Source-only until then.
36. Task 25: Ruling: codex labelled most findings "plan-mandated" meaning "required by the plan and unmet", not "the plan mandates the defect"; treated as ordinary findings.
37. FINAL REVIEW launched (Workflow wf_00c6e187-a20, task wn0wtcgj1): 8 area reviewers (gateway-auth, vault-own-key, render-injection, review-flow, document-model, spec-coverage, tests-ci-docs on fable; ledger-triage on opus) → one opus adversarial verifier per area → opus synthesizer writing final-review-findings.md. Range 7d98605..99e627f; package review-7d98605..99e627f.diff. Ruling: 17 agents, above the medium 10-agent guideline — ultracode is on and the owner asked to triple-check security — cost if wrong: tokens only.
38. Ruling: R259 one fix wave as seven sequential group fixers sharing the full findings list, then one scoped re-review — 57 findings over ~120 files exceed one context; sequencing keeps fixers off each other's files — cost if wrong: more tokens than one fixer.
39. Ruling: R260 F-5, F-6, F-8 fixed now, overriding the triage deferral of ledger 559/693 — the deferral's premise (Sign out opens an erase prompt) is false in code; a shared computer stays usable as the previous user — cost if wrong: more vault-protocol and Worker code in this merge.
40. Ruling: R261 F-4 the unlocked data key lives in memory only, shared between open vault pages over BroadcastChannel — the owner distrusts keys kept in browser storage, and deleting the record on pagehide gives the same reload behaviour with weaker protection — cost if wrong: an own-key user unlocks again after reloading their only Review-MD tab; reversible by restoring the IndexedDB record and documenting the at-rest risk.
41. Ruling: R262 F-12 vault writes 1 s apart, honour retry-after, per-minute count shared across vault frames; Worker's stateless spacing stays (task-9) and is documented — spec 8.2 says the gateway enforces it — cost if wrong: one more coordination path in the vault.
42. Ruling: R263 F-13 implementer part only (contract workflow loud when it did not run; mock gains GitHub's three refusals with plain app copy); the live contract run is an owner action raised at finish — no test-org secrets here — cost if wrong: S1-S7 remain unverified at merge.
43. Ruling: R264 F-14 gate Chromium-only tests, add CI timeout and failure traces; first Firefox CI run is an owner action — it needs a push — cost if wrong: CI may still find Firefox failures on first push.
44. Ruling: R265 F-27 no lockfile regeneration; pins enforced by scripts/pins.test.mjs over package.json and package-lock.json, plus Dependabot ignores — project rule is npm ci only — cost if wrong: prosemirror-* are held by the lockfile alone, but drift below a floor now fails tests.
45. Ruling: R266 F-29 Trusted Types report-only and no WAF until M3 (spec §12); spec 9.1.6 names, SECURITY.md accepted limits and a README preview note fixed now — cost if wrong: the preview runs without TT enforcement until M3.
46. Ruling: R267 F-30 guard /api/config with checkApiRequest and GET only — cheap; keeps SECURITY.md's "one exception" true — cost if wrong: none expected (the client already sends X-ReviewMD).
47. Ruling: R268 F-38 opt-in to remember older-style keys deferred to M2; copy now says such a key is kept only until lock, close or reload — safe default; vault group is the heaviest — cost if wrong: outside collaborators re-enter classic keys after each lock.
48. Ruling: R269 F-44 (PLAUSIBLE) strip SVG animation, no rasterizing — cheap — cost if wrong: static filter-heavy SVGs can still cost one paint.
49. Ruling: R270 F-52 the 50,000-node budget stays (R107/R111); copy says "too long", README states limits; virtualization M2 — cost if wrong: large tables stay Source-only.
50. Ruling: R271 F-11 match GitHub's pre/code painting and add the two-file test with an absolute ceiling; report rather than loosen if unmet — cost if wrong: a perf test that may need recalibration.
51. Ruling: R272 hand-offs: anchor JSON cap and file-comment quote (lone CR) to G6; per-comment sanitize cost measured on a 65,536-char body by G3 and bounded over 100 ms; rate-limit namespace ids documented by G4 — no area examined them — cost if wrong: a missed edge stays for M2.
52. Ruling: R273 the triage's 118 defers and the reviewers' declined lists stand, except ledger 258, 457, 559, 693 and the four hand-offs; all go to the owner at finish — cost if wrong: a deferred item an owner would have wanted in M1.
53. Ruling: R274 F-11 parked as a known Chromium text-shaping cost: in the real app the 780 KB single-line CJK fence after the 400 KB one takes ~70 s with every CSS variant (trace: all in InlineNode::ShapeTextIncludingFirstLine; a fresh page, a reload or a 0.01px font change avoids it), so no CSS fix exists; README accepted-limit sentence added before the re-review, upstream Chromium report (font-size repro) is an owner action, a font-nudge workaround is left for M2 — cost if wrong: a reviewer who opens two files each holding a single line of hundreds of KB in a row, in Chromium, waits up to about a minute on the second.
54. Ruling: R275 fold four gate/wave leftovers into the fix wave as a tail before its one re-review (T1 first-Source-draw regression, T2 comment panel past the window bottom from G6's note, T3 linear-text timeout 30 s, T4 README F-11 limit); brief final-fix-tail-brief.md — they came from the wave itself and the single re-review then covers them — cost if wrong: a slightly larger re-review scope; no second wave follows the re-review.
55. Ruling: R276 the one scoped re-review of 99e627f..8775084 fans out to 8 reviewers (G4, G5, G1+G2, G6, G3, G7, Tail, plus an integration reviewer over the 29 files several groups changed) each followed by one adversarial verifier when it reports anything — up to 16 agents, above the 10 guideline — the fix range is ~9,100 lines over ~160 files and ultracode is on — cost if wrong: tokens only; it is still one re-review, with no fix wave after it.
56. Ruling: R277 F-2 residual (verifier CONFIRMED, rated Important): in a file that starts with two U+FEFF a trimmed footnote call still drops its definition, because github-shape slices with unshifted offsets — parked with the two-U+FEFF chip-offset minor as one M2 fix (add the shift in github-shape.ts and schema.ts); the core F-2 input is fixed and editors do not write two byte-order marks; there is no second wave — cost if wrong: such a file with a call like `[^ x]` shows without that footnote's text, with no notice.
57. Ruling: R278 G4 NB-1 parked: the 25 s token redeem timeout (F-33) also covers both sign-out routes, so on a stalled GitHub token endpoint Sign out can take ~30 s and Sign out everywhere ~35 s with no progress shown — M2: 25 s for callback and refresh only, logout keeps 5 s, and the client shows progress — needs a GitHub stall — cost if wrong: during a stall, closing the tab before sign-out finishes leaves that browser signed in.
58. Ruling: R279 G5 NB-1 parked: a damaged vault write count (localStorage rmd-vault-writes) reads as a full window stamped now on every read, so own-key writes stay refused until the vault site's data is cleared — M2: replace a damaged value with a full window that expires after a minute — only the vault writes that key, so it needs storage damage or tampering — cost if wrong: that person cannot post with their own key until they clear site data.
59. Ruling: R280 G7 NB-2 stands per R263: the contract workflow runs on push and same-repo PRs to main and weekly, so once the owner sets the test-org secrets they are present during those contract runs (test step only; fork PRs get none) — the owner decides at setup whether to narrow the triggers to schedule and manual — cost if wrong: the test-org keys, including a classic key with repo scope, are in the environment of dependency code on each such run.
60. Ruling: R281 the other new-breakage items are Minor and parked to M2 (listed as minor (deferred) lines below) — none blocks a review, loses a posted comment or exposes a key; no second wave — cost if wrong: small doc and copy inaccuracies and two rare rendering slips stay until M2.

## Deferred minors (119)

1. Task 2: minor (deferred): `/#/x` is the same request as `/` (fragment dropped) — add a comment
2. Task 2: minor (deferred): app check `csp.includes("frame-ancestors 'none'")` is a substring match — parse the directive like the vault check
3. Task 2: minor (deferred): fetch-error catch drops err.cause — include it in the failure line
4. Task 2: minor (deferred): `process.exitCode = 2; process.exit()` → `process.exit(2)`
5. Task 2: minor (deferred): origin trailing slash normalized twice
6. Task 2: minor (deferred): smoke spec hardcodes port (covered by F2's origins module)
7. Task 2: minor (deferred): ci.yml lacks concurrency group / timeout-minutes
8. Task 2: minor (deferred): stub `redirect` method is dead code
9. Task 2: minor (deferred): e2e origins duplicated in test/e2e/origins.ts and wrangler.jsonc env.e2e with no check they agree
10. Task 2: minor (deferred): stray `_unused` script in package.json:35
11. Task 4: minor (deferred): limiter checks the per-minute cap only when a job reaches the head; queued bursts wait ~19 s before write_cap
12. Task 4: minor (deferred): plainGithubMessage strips tags but is not HTML-safe — clients must render error messages as text (carry into Task 13)
13. Task 4: minor (deferred): bind cache never evicts and keys on raw tokens — prune + hash
14. Task 5: minor (deferred): empty line mid-hunk skipped (hunks.ts:165) — a stripped blank context line would shift later RIGHT numbers (GitHub patches keep " ", so latent)
15. Task 5: minor (deferred): hunks not bounded by declared counts (multi-file diff would mis-parse; GitHub gives per-file patches)
16. Task 5: minor (deferred): missing tests — context lines starting with +/-/\ after marker, truncated body, CRLF patch, hunkOf/isAdded true on a populated index
17. Task 5: minor (deferred): duplicate line across hunks → last wins (invalid diff only)
18. Task 4: minor (deferred): runStream duplicates send's fetch options — share a fetchUpstream helper before adding timeouts/AbortSignal
19. Task 6: minor (deferred): `shared/metadata.test.ts:393-404` (test 16) is titled "exceeds 60000 bytes", but the comment cap (65,536 chars) trips first, so it never exercises the proposal cap. The report admits this. Retitle it, or unit-test the decoder cap indirectly with a payload that is under 65,536 chars and over the cap (impossible, so just retitle).
20. Task 6: minor (deferred): Encode does not validate path, line, blobSha, `startLine <= endLine` or `v`. A caller can encode metadata that parse will reject. R33 covered only the size caps. Consider a shared validator reused by encode.
21. Task 6: minor (deferred): `parseDiffBlock` returns a hard-coded `consistent: true` that callers ignore (`metadata.ts:585`), and it builds a `RegExp` inside the loop (`:577`). Simplify it to return `string | null`.
22. Task 6: minor (deferred): `validateAnchorMeta` and `validateProposalMeta` use long `includes` chains. The key count plus per-key type checks already imply them. Cosmetic.
23. Task 6: minor (deferred): `String.fromCharCode(...Array.from(bytes))` (`:455`) spreads up to ~49k arguments. That is under engine limits but fragile. Prefer a chunked loop.
24. Task 6: minor (deferred): Test names are long, brief-copied sentences (e.g. `shared/metadata.test.ts:21`, `:68`, `:113`). Shorten them.
25. Task 7: minor (deferred): **Rarely flaky tamper test.** `seal.test.ts:62` builds the tampered value by replacing the last two characters with `'AA'`. If the real ciphertext already ends in `AA` (about 1 in 4,096 runs, since the IV is random), `tampered === v`, unseal succeeds, and the test fails. Fix: flip a character to one that is guaranteed to differ, for example `last === 'A' ? 'B' : 'A'`, or XOR a byte of the decoded ciphertext and re-encode.
26. Task 7: minor (deferred): **serializeCookie trusts name/value.** `cookies.ts:34` interpolates `name` and `value` directly. A value holding `;` could append attributes, including `Domain=`, which would break the "never Domain" guarantee. Today the only callers pass sealed base64url values or `''`, so nothing is exploitable now, but a cheap guard (throw unless both match a cookie-token pattern such as `/^[A-Za-z0-9_\-.]*$/`) makes the invariant hold regardless of caller. Related: a `NaN` maxAge produces `Max-Age=NaN` (`Math.max(0, NaN)` is `NaN`).
27. Task 7: minor (deferred): **kid collision skips the previous key.** `seal.ts:81` picks the first ring entry with a matching kid. If current and previous are different keys whose 8-hex kids collide (about 2^-32), values sealed under the previous key fail to unseal. The impact is a forced re-login with negligible probability. Accept it, or have `loadKeyRing` drop or flag a previous key whose kid equals the current kid.
28. Task 7: minor (deferred): **Non-canonical base64url accepted.** `fromB64u` (`seal.ts:20-28`) accepts non-zero trailing bits, so one sealed value has several string spellings that all unseal. This is harmless for confidentiality and integrity, but sealed strings must not be used as unique identifiers, for example in replay or deny lists. A comment would suffice.
29. Task 7: minor (deferred): **kid derivation only shape-tested.** `seal.test.ts:20` asserts `/^[0-9a-f]{8}$/` but not that the kid equals the first 8 hex characters of SHA-256 of the key bytes (R24). A single known-answer assertion (for example, computing the SHA-256 of `new Uint8Array(32).fill(1)` in the test) would lock the derivation down.
30. Task 7: minor (deferred): **Thin test evidence in the report.** The report states RED/GREEN and "207/207" without command output, so I could not confirm that the output is free of warnings. Not re-run, per instructions.
31. Task 7: minor (deferred): **Quoted cookie values are not unquoted** (`cookies.ts:23`). This is fine because sealed values are never quoted and a quoted value fails closed in unseal. Noted only for completeness.
32. Task 8: minor (deferred): M8 `login` is a sync function wrapping an async IIFE, and `clearCookies` uses `name!` and a cast — style only.
33. Task 8: minor (deferred): `.dev.vars` gets mode 0o600 only when first created; an existing file keeps its old mode (chmod after write).
34. Task 8: minor (deferred): stray blank line in worker/auth.test.ts.
35. Task 8: minor (deferred): sign-out can take ~10 s worst case (two sequential 5 s-capped GitHub calls); consider ctx.waitUntil for the revocations.
36. Task 2: minor (deferred): package.json has a leftover `_unused` script (vault vite on 5274) — remove in the final fix wave.
37. Task 3: minor (deferred): M5 stale fork default branch on re-run; M6 `(skipped: …)` suffix in test names; M7 no stubbed-fetch test of the seed script's idempotent re-run.
38. Task 9: minor (deferred): M2 WRITE_LIMITER is spent before the Own check (comment it); M3 double withApiHeaders wrap; M4 unreachable duplicate-cookie branch; M5 dead `void deps` setup; M6 RED evidence missing (the fix round must capture RED).
39. Task 9: minor (deferred): the "executor-provided signal is combined with the timeout" test only checks a signal exists; the AbortSignal.any combination path is untested (the executor passes no signal today).
40. Task 3: minor (deferred): missing space in `m &&(` at scripts/seed-test-org.mjs:43 (lint-level style).
41. Task 10: minor (deferred): M9 tokenFor reads every record (add getToken); M10 report summarised RED instead of pasting it (the fix round must paste RED).
42. Task 11: minor (deferred): M9 `appOrigin` option unused (brief-mandated signature); M10 protocol RED reconstructed (process note).
43. Task 10: minor (deferred): N2 memory entries put before setup / in session mode carry `until: undefined` (session mode by design; pre-setup puts — check in Task 12's flow); N3 `passphraseTuning` floor is a production-exported mutable object — move to a non-exported binding with a setter only in crypto.testing.ts (final fix wave); N4 crypto.test.ts restores the seam outside `finally`; N5 after WipeBlockedError the deleteDatabase request stays queued — the keys UI must not say "nothing was deleted" (carry into Task 12).
44. Task 11: minor (deferred): N3 e2e try-block indentation (test/e2e/vault-handshake.spec.ts).
45. Task 12: minor (deferred): M6 e2e passphrase-setup steps copied four times (extract a helper).
46. Task 12: minor (deferred): N1 a frame's memToken reply while the Sign-out dialog is open re-renders the key list with live Remove buttons behind the modal (no bad state); N2 e2e GitHub abort pattern has an unescaped `.` (over-blocks, safe).
47. Task 13: minor (deferred): N1 a write still in the old queue after sign-out could re-raise the slow-down banner (use-gateway.ts:298); N2 raw-answer decode uses Date.now() instead of the injectable clock (worker-gateway.ts:491).
48. Task 14: minor (deferred): a vault event that arrives while the PR is still loading and the load then fails is not retried automatically (Try again covers it).
49. Task 15: minor (deferred): M7 corpus docs 21 (CR-only) and 22 (mixed EOL) are prose fiction rather than LLM-style technical docs.
50. Task 15: minor (deferred): N1 the prose text-to-source line match can land inside link/image markup (stays within the block); N2 schema.test.ts would still pass if the global patch returned, because test setup installs the event functions first.
51. Task 16: minor (deferred): Minor 3 — headings nested in lists/tables/footnotes are not fragment targets (GitHub fidelity, not safety). Other minors folded into fix round 1 under R40 (security-relevant or trivial).
52. Task 16: minor (deferred): Playwright UI-mode/VS Code global setup can run built-app specs against a stale dist/.
53. Task 16: minor (deferred): protocol #3 GuardedText cast lint gaps; build-marks #3 latent code_block serializer (carry to Tasks 19–21); spec trusted-types list sync (docs task).
54. Task 18: minor (deferred): app frame-src 'self' could narrow to {{APP_ORIGIN}}/sandbox/ (defense in depth against a compromised frame navigating itself to app/vault pages; outside destinations already blocked by frame-src — fix-round e2e asserts it).
55. Task 18: minor (deferred): close unexpected transferred ports on frame replies; structured-clone size of a hostile reply cannot be bounded (needs code execution in the frame) — accepted limit.
56. Task 18: minor (deferred): vault-client opaque-origin test only proves no window listener exists — rename to say so.
57. Task 18: minor (deferred): corpus "page unchanged" snapshot is textContent + count only (attributes/styles/app chrome not compared).
58. Task 18: minor (deferred): the corpus `onerror` payloads would hit the sandbox CSP (no 'unsafe-inline') before setting rmdPwned; the positive control does not exercise the `frame script-src-attr` violation path (re-review out-of-scope note).
59. Task 18: minor (deferred): the error and timeout fallbacks offer no retry (only over_limit does), so a transient failure needs a reload (Opus out-of-scope note).
60. Task 18: minor (deferred): comments in date-budget.ts and mermaid-sandbox.ts call date-free Mermaid work "linear" (the per-section filter at ganttDiagram-3PRQTZWP.mjs:1569 is sections x tasks; at the 50,000-char cap the controller measured a 349 ms longest main-tab task, source shown) and imply the 10 s watchdog can preempt work on a shared thread (it acts only after the synchronous render yields).
61. Task 18: minor (deferred): the date-read e2e's 3 s deadline starts after scrolling and earlier assertions, not at first visibility (codex).
62. Task 18: minor (deferred): the cytoscape positive control does not cover the exemption's style.length === 1, !important priority, or cssRules.length === 0 conditions (opus + codex); add head rules with an extra declaration and with !important.
63. Task 18: minor (deferred): the nested control asserts Chromium's exact serialization 'selector #rmd-diagram .n &'; a future Chromium that writes it differently fails loudly (upkeep, opus).
64. Task 18: minor (deferred): under a very coarse clock (100 ms) a real wait that reads as exactly one step is charged (up to ~2 steps); accepted trade-off of F4.4 (opus).
65. Task 19: minor (deferred): threads.test.ts lacks a LINE-thread anchor with a mismatched path (expects plain `line`), and the proposal `startLine > endLine` clause is unreachable through the parser (defensive only).
66. Task 19: minor (deferred): test/mock-github/handlers.ts draft threads always get diffSide RIGHT (fine while the app only drafts on the RIGHT side, per R30).
67. Task 20 re-review 1: claude opus j_mxl7xaui1917293c Approved (9/9 findings closed). codex j_mxl7xd6ebee3c94c failed (ChatGPT usage limit until 9:02 PM). Opus Minors (quoteRuns bound vs text length; no checkDocMap quoteRuns tests) -> fix 2 dispatched to claude sonnet j_mxl84hz9f0928dc3. Task 20: minor (deferred): locateQuoteMatch's fallback line estimate spreads one textblock's offset over a multi-textblock block's lines when alignment fails (pre-existing; Opus re-review 1 out-of-scope). Task 20: minor (deferred): choosing among identical highlight ranges on click (R153 not-adopted list).
68. Task 21: minor (deferred): UnsavedEditField autoFocus fires on every remount (a card moving groups or Show resolved toggling can steal focus) — focus only when an edit is first kept.
69. Task 21: minor (deferred): the "Unsaved edits" group has no "already sent" explanation alert.
70. Task 21: minor (deferred): Dismiss in the Unsaved edits group focuses the document, not the next remaining field.
71. Task 21: minor (deferred): updateDraft/deleteDraft show "already sent" for any conflict, including GitHub 409/422 unrelated to draft state (same fix shape as R182).
72. Task 21: minor (deferred): inline style on the selected mention option (from part B1).
73. Task 21: minor (deferred): the immediate-Tab (before paint) keyboard path is unit-tested only; the e2e test waits for the button.
74. Task 22: minor (deferred): R115 750-cell open is load-sensitive on 2 workers (1,651/1,917 ms vs ~1,070 alone) — consider recording rather than holding it to the limit under parallel load, or isolating it.
75. Task 22: minor (deferred): an Approve/Request changes that creates a pending review and then hits head_moved leaves an empty pending review the hook doesn't know about (no Discard shown).
76. Task 22: minor (deferred): the resolve note can show on the viewer's own all-PENDING threads (GitHub can't resolve those) — hide ResolveControl when every comment is PENDING (needs a live check of viewerCanResolve).
77. Task 22: minor (deferred): filesTruncated never shown ("and N more" understates past 300); behind/identical compare shows empty lists without a sentence; "and N more" after the newest 50 commits is misleading.
78. Task 22: minor (deferred): compareHeads is non-stream with no byte cap; compare bodies carry patches (consider per_page or the stream path with a cap).
79. Task 22: minor (deferred): tests missing for the Comment 3-round cap, forget() on not_found, submitReview's own head_moved in e2e; the mock's second move records fromOid as the previous moved head.
80. Task 22: minor (deferred): pendingCardFocus set by onResolved lingers if refreshThreads fails.
81. Task 22: minor (deferred): an in-flight submit that finishes after the page head changed sets a stale moved entry (hidden by from===headOid; reappears with seen=false only if the head returns) and can leave focus on a now-disabled Submit.
82. Task 22: minor (deferred): submit()'s head_moved rounds reuse the acknowledgement captured at the press; only a quiet reload mid-flight could change the list.
83. Task 22: minor (deferred): after a draw failure, a successful redraw does not re-report ok (stays too_large — conservative).
84. Task 23: minor (deferred): R126 Source-token-cap draw (limit 500 ms) is load-sensitive on 2 workers, like R115 — same remedy (record, or isolate, under parallel load).
85. Task 23: minor (deferred): the doubled back-off interval is not shared across tabs (only waitUntil is) — Opus M3.
86. Task 23: minor (deferred): tick() takes no AbortSignal and worker-gateway has no request timeout; a hung pollPr holds the lock — Opus M8 (gateway-wide timeouts: final review).
87. Task 23: minor (deferred): R122 linear-text "stray !, < and ]" timing test has now failed under full-suite parallel load three times (Task 21, Task 22 fix, Task 23 fix); always passes alone — make it robust (median of runs, or a looser ratio under load).
88. Task 23: minor (deferred): the "older digest cannot move the next tick earlier" test also passes on the base (behaviour pre-existed).
89. Task 23: minor (deferred): a manual refresh that succeeds while a refresh is owed doesn't clear the owed flag → one redundant listThreads next interval.
90. Task 23: minor (deferred): rmd-poll-wait:* localStorage entries are never removed (harmless, small).
91. Task 23: minor (deferred): an always-failing thread read retries a full multi-page readThreads every 30 s (no back-off of its own) — costly on thousands of threads.
92. Task 25: minor (deferred): unreachedControls scans only header and main (claude #5).
93. Task 25: minor (deferred): README step 3 suggests a placeholder first deploy that publishes wrong CSP/framing origins; point to the dashboard subdomain first (claude #9).
94. Task 25: minor (deferred): check-deploy does not check the app's /sandbox/mermaid document and CSP (codex), which revised R249 relies on.
95. Task 25: minor (deferred): render.spec N7 skips CSP enforcement in a Worker outside Chromium; only report delivery is Chromium-only (codex).
96. Task 25: minor (deferred): SECURITY.md gives the 8-hour access token only; refresh sessions last up to 30 days and GitHub revocation at sign-out is best-effort (codex).
97. minor (deferred): a file that starts with two U+FEFF shifts source chips one character early (G2 hand-off: src/doc/renderer/schema.ts slice(), github-shape.ts callsIn) — spec 8.6 byte-for-byte; a one-line offset fix each, for M2.
98. minor (deferred): `.doc .ProseMirror code` (0,2,1) outranks `.rmd-code code`, so fence code gets inline code's background, padding and radius, unlike GitHub (G3 note) — perf-sensitive CSS, for M2 with the F-11 follow-up.
99. minor (deferred): F-51 trade-off — a hostile file of many short lists waits up to 20 s in the parse Worker before the "too long" notice (page stays responsive); micromark container-exit cost goes in the upstream report (G1).
100. minor (deferred): F-3 residual — cmark-gfm's case-fold table may be older than some Unicode case pairs (Georgian Mtavruli, Cherokee), so Review-MD could merge footnote labels GitHub keeps apart in those scripts (G1).
101. Ruling: R281 the other new-breakage items are Minor and parked to M2 (listed as minor (deferred) lines below) — none blocks a review, loses a posted comment or exposes a key; no second wave — cost if wrong: small doc and copy inaccuracies and two rare rendering slips stay until M2.
102. minor (deferred): README.md:36 still gives the parse time limit as "2 seconds plus 2 milliseconds per KiB"; F-51 added 0.012 ms per KiB per list/quote/footnote line, capped at 20 s (guard-protocol.ts:39-53) (re-review G1+G2 NB-1, Integration I-3/NB-1).
103. minor (deferred): README.md:90 says an unusable session key switches GitHub sign-in off "rather than signing people out"; with a bad SESSION_KEY_PREVIOUS signed-in tabs see "Your GitHub sign-in ended" (re-review G4 NB-2).
104. minor (deferred): 'On a newer version' group says a comment the person just added after a push was "written on a newer version of this file" (src/review/Margin.tsx:353, use-pull-request.ts:58-60, 87-88; from F-16) (re-review G6 NB-1).
105. minor (deferred): F-43's preview error listener can call linkPreviewPlaceholder twice for a picture, leaving an empty placeholder link and no image (src/doc/renderer/nodes/html-block.ts:75) (re-review G3 NB-1).
106. minor (deferred): H3's tag cap (4,096 `<`) also catches long flat HTML comments, shown as plain text whose line breaks collapse because the plain fallback has no white-space: pre-wrap (src/review/ThreadCard.tsx:256-279) (re-review G3 NB-2 and its out-of-scope note).
107. minor (deferred): every `conflict` from addDraftThread now offers the file-comment fallback, including UNPROCESSABLE refusals for other reasons (src/doc/DocumentComments.tsx:304) (re-review G7 NB-1, PLAUSIBLE; disclosed by G7).
108. minor (deferred): test/e2e/comment.spec.ts:187 has two statements on one line (tail T2 test) (re-review Tail NB-1, Integration NB-2).
109. minor (deferred): plain /api/auth/logout is not bound to X-RMD-Uid (logout-everywhere is); a stale tab's Sign out ends whichever GitHub sign-in that browser holds (worker/auth.ts:335-348) (re-review G4 and Integration out-of-scope).
110. minor (deferred): pre-existing — a refresh answered 503 or 400 shows "Your GitHub sign-in ended. Please sign in again." even when the sign-in button is hidden (src/gateway/worker-gateway.ts) (re-review G4 out-of-scope).
111. minor (deferred): rmd:renew-pending stores a time that is never read, so a flag left by a 429/5xx refresh has no age limit and a much later real takeover gets the softer "renewal was cut off" copy (re-review G4 out-of-scope).
112. minor (deferred): own-key sign-out also clears the browser-wide rmd:renew-pending marker, which a GitHub-mode tab mid-renewal relies on (src/gateway/use-gateway.ts:180) (re-review Integration out-of-scope).
113. minor (deferred): after an own-key sign-out, answering Yes in the Keys window erases the keys but the app's notice still says the keys are locked (src/App.tsx:41) (re-review Integration out-of-scope).
114. minor (deferred): G5's use-gateway.ts changes (lock before own-key sign-out, vault-erased branch) have no unit cases in use-gateway.test.tsx; covered only by e2e own-key specs (re-review Integration out-of-scope).
115. minor (deferred): pre-existing — Discard announces "Your pending review was discarded." even when no pending review was found (src/review/SubmitPanel.tsx:279), easier to reach since F-42 (re-review G6 out-of-scope).
116. minor (deferred): SVG animation can survive R269's strip inside a nested data: SVG in `<image href>` (src/doc/trusted.ts; F-44 follow-up, PLAUSIBLE) (re-review G3 out-of-scope).
117. minor (deferred): pre-existing — GitHub's own UNPROCESSABLE and 409/422 text passes through plainGithubMessage to the person for refusals the app does not special-case (shared/gateway/decode.ts:88-110) (re-review G7 out-of-scope).
118. minor (deferred): check-deploy's shared-host list is partial, so two tenants of an unlisted host (for example ngrok-free.app) pass as same-site (accepted design, F-54/F-55) (re-review G7 out-of-scope).
119. minor (deferred): hostile-input R126 token-cap test (Source 1 < 500 ms) has a thin margin on this machine before and after the wave (single-worker max 461 / 495 ms) and failed once under two-worker load; CI may flake on it (tail T1, re-review Tail out-of-scope).

## What the final whole-branch review declined (158)

The final review's eight areas each listed what they examined and chose not to report, with the reason. Copied verbatim from its findings file; ruling R273 keeps these as declined.


These are points each area examined and chose not to report, kept for the controller to rule on. A note in brackets marks a line that conflicts with or is covered by a finding.

### gateway-auth (24)

1. Token reaching the page, a log, an error body or a URL: none found. Tokens go only into sealed HttpOnly cookies and into Authorization headers to the configured GitHub origin with `redirect: 'manual'`. The only log line is `{ requestId, kind, op, status, ms }`.
2. Cookie sealing (`worker/seal.ts`): AES-256-GCM, HKDF per purpose, AAD binding, random IV, previous-key support. No defect. The 32-bit kid and non-canonical base64url are already deferred (ledger 204, 205).
3. Sign-in flow: 256-bit state compared in constant time, PKCE S256, state checked before `error`/`code`, exact `redirect_uri`, `returnTo` limited. No open redirect or login-CSRF path found.
4. Install/authorize mix-up: the manifest sets `request_oauth_on_install` false with no `setup_url`; a stateless callback fails closed as `expired`.
5. CSRF and origin guards on every non-navigation /api route; GET without Origin allowed only with `Sec-Fetch-Site: same-origin`; `/api/config` and `/api/csp-report` deliberately unguarded. [Conflicts with F-30, which spec-coverage reported and the verifier confirmed.]
6. Operation catalog: typed validators, unknown keys refused, constant query text, encoded REST paths, ownership checks tie ids to the named PR.
7. In GitHub mode a compromised page can name any PR the user can reach: accepted in spec 9.3.
8. `getImageBlob`, `renderMarkdown` and `searchMentionable` do not verify the PR number: they stay inside the named repository with the user's own token.
9. Write spacing not enforced in the Worker: ruled in task-9-rulings.md. [F-12 covers the vault only.]
10. Cloudflare rate-limit bindings are approximate, and WRITE_LIMITER is keyed by session id: spec 9.2 calls these approximate dampers.
11. Proxy timeout bounds time-to-headers only: ruled R48.
12. Two tabs refreshing at once: Web Locks plus the gen check; in-memory fallback limits documented.
13. Refresh skips the gen and uid/sid comparison when the access cookie is absent: normal after 8 hours; the refresh token is the credential.
14. An access token issued just before the 30-day cap lives up to 8 hours past it: inherent and small.
15. Plain sign-out leaves the freshly issued refresh token unrevoked: it never leaves Worker memory; spec 9.1.8.
16. Tokens from the callback are not revoked when GET /user fails or the response is `misconfigured`: hygiene only.
17. Any duplicated cookie name makes guarded calls answer 400 (cookie-tossing denial of service): spec 8.4 requires rejecting duplicates; the README warns about sharing the workers.dev subdomain.
18. AUTH_LIMITER can make sign-out answer 429 without clearing cookies: the app shows the "couldn't reach the server" notice.
19. GET /api/session needs Sec-Fetch-Site, so Safari before 16.4 cannot use GitHub sign-in: old browsers only.
20. `pr.number` has no upper bound below 2^53: cosmetic.
21. `deploy.mjs` passes the origin through a shell: operator's own environment.
22. `wrangler.jsonc` has no routes and no `workers_dev: false`: set per deployment; /api on workers.dev fails the exact-Origin check.
23. `shared/metadata.ts`: strict parsing with caps; no M1 defect.
24. `scripts/setup-github-app.mjs`: state-checked local callback, secrets never printed, permissions match spec 9.1.10. The `.dev.vars` mode is ledger 236.

### vault-own-key (22)

1. Safari/WebKit storage partitioning: ruled R252 and documented in README. Nothing further found beyond VK-2 and VK-3. [The missing in-app note is F-23.]
2. Passphrase derivation (PBKDF2-SHA256, 600,000 iterations, 16-byte salt, floor in code, 12-character minimum): matches spec 8.3.
3. PBKDF2 iteration count not stored in the vault config: only a future-migration hazard.
4. AES-GCM nonces: fresh 12-byte IV per encryption, AAD binds owner and kind (R50).
5. AES-KW wrap/unwrap and HKDF from PRF output (R49): fine.
6. Passkey registration fails closed without PRF (R52), UV required, allowCredentials pinned; orphan passkeys cosmetic.
7. postMessage handshake, frame side: exact origin, `source === parent`, one port accepted once; no bypass.
8. postMessage handshake, app side: port sent with exact targetOrigin; equivalent to or stronger than the spec's wording.
9. Tokens on BroadcastChannel (`memToken`): readable only by vault-origin documents under `script-src 'self'` (R10).
10. Nothing key-derived crosses to the app: status carries owner, login and kind only.
11. Hash parameters on keys.html forged by a third-party link: only pre-fill, auto-close and the choice of validation PR. [The validation-PR effect is F-24.]
12. Moving the system clock back extends the unlock window: needs device control (see F-4).
13. TOCTOU in `getUnlocked` between tabs: very narrow, self-healing.
14. Storage-mode switch with only frame-held memory keys skips the erase confirmation: rows stay labelled "this session only".
15. A second Keys window does not re-route on `locked`: stale token not usable by any frame.
16. WipeBlockedError path: delete completes when other tabs close; copy matches (R58).
17. `persistClassic` has no UI: stricter than spec 7.1, not a defect for M1. [Spec-coverage reported this and the verifier confirmed it as F-38.]
18. Vault CSP and assets config match 8.3, apart from keys.html framing (F-26).
19. Cross-tab app sign-out not propagated: parked under R258 and belongs to the auth/gateway reviewer. [See F-5, F-6, F-8 and ledger 693.]
20. Shared `vault` user key for recent PRs and prefs (R72): ruled; reported only where it compounds VK-3.
21. Popup opened with noopener, so repeated Keys clicks open several windows: cosmetic (R55).
22. No rate limit on passphrase attempts: guessing is offline anyway; PBKDF2 cost is the control.

### render-injection (19)

1. Script injection through Markdown, raw HTML and comment HTML: no reachable sink in the single DOMPurify config, text check and second address pass.
2. URL schemes (`url.ts`): javascript, data, vbscript, control characters, backslashes, protocol-relative and scheme-only forms refused.
3. DOM clobbering: id and name never kept; headings prefixed `user-content-`; data-* stripped from previews and comments.
4. PR titles, paths, branches, logins: React text or textContent; the few href sinks are validated or encoded.
5. Mermaid sandbox: `sandbox="allow-scripts"`, inert CSP, port transferred once, replies shape-checked, no window `message` listener.
6. Mermaid directive and frontmatter overrides blocked by `secure`; securityLevel strict; mermaid 12.4.1 is above the pin.
7. A Mermaid infinite loop freezing the tab where sandboxed frames run in-process: known and accepted (spike S8).
8. A hostile sandbox sending an oversized reply: memory nuisance after script execution in the sandbox.
9. Trusted Types report-only, and policy names differ from the spec: an M3 item; the inert policy stays private and ESLint bans `createPolicy` elsewhere. [Spec-text sync is in F-29.]
10. App CSP lists GitHub image hosts no code path uses: spec 9.1 item 6 requires the list.
11. Images on GitHub's own domains always show as placeholders: matches spec 7.12.
12. Images inside comments replaced by "Image not shown" text: spec 7.12 covers document images only.
13. Camo leaks view timing to the image host: same as github.com; accepted by spec 7.12.
14. The `/sandbox/*` _headers block detaches and re-adds the CSP in one rule: Cloudflare applies unset before set. [check-deploy does not verify it; see F-55.]
15. CSP on SPA deep links and `/sandbox/<other>` fallbacks: `/*` covers them; index.html under the sandbox CSP is inert.
16. Document links to the app's own `/api/auth/login`: login and callback are state-bound. Handed to the auth reviewer, whose declined item 3 covers login-CSRF.
17. The visible quote in file-level comments re-emits selected text as Markdown (`shared/metadata.ts:162`), including a lone-CR edge. Handed to the metadata or review-flow reviewer. [Not examined by any area; needs an owner.]
18. Per-comment `sanitizeHtml` runs on the main thread without the Worker clearance used for document blocks: DoS-budget area, size caps exist; not examined in depth. [Not examined by any area; needs an owner.]
19. When `sanitizeHtml` refuses a comment, the plain fallback shows the raw body including the hidden `<!-- reviewmd:anchor ... -->` marker: cosmetic and rare.

### review-flow (21)

1. Uncapped retry-after wait in the write queue: mandated by the Task 13 brief and spec 9. Only the cancel behaviour is reported (F-41).
2. R171: after a push, every new comment in an older pending review becomes a file comment: a recorded ruling (depends on S2). Its side effect is F-39.
3. Comments on the removed (LEFT) side shown as Outdated: spec 7.8 puts threads whose line no longer exists there.
4. Prose line positions approximated by share of lines: known approximation (Tasks 15 and 20).
5. Source-view comments on text with Markdown syntax highlight the whole line in Rendered: R162.
6. The 1,000-character selection notice mentions the margin, which exists only in Source view (R161): copy nit.
7. A lost response followed by a second press creates a duplicate comment: GitHub has no idempotency key; drafts can be deleted.
8. Edits to a non-last comment not picked up by the digest below 100 threads: spec 7.15 promises new comments and resolution changes only.
9. Threads with more than 100 comments show the first 100: extreme edge. [Fixed after the PR opened by R293: the first comment and the latest 100, with a count of the replies between.]
10. A failed @mention search is cached as empty for the composer's life: participants still work (R165).
11. Approve from an adopted review on an older commit records the approval against that commit: GitHub behaviour unconfirmed; the gate follows R185. [Depends on F-13's contract run.]
12. `getPendingReview` throws `upstream` if GitHub returns a null commit: unconfirmed GitHub behaviour.
13. Submit pressed while the first draft's `createPendingReview` is queued can show GitHub's conflict: narrow race, no data loss.
14. A Comment review with stale draft cards and no summary can leave an empty pending review: narrow; the next action adopts it.
15. `shared/diff/hunks.ts`: headers, blank lines, CRLF, no-newline marker, malformed headers checked; no wrong mapping.
16. `routes.ts` and deep links: host anchoring, validation, encoding and the sign-in return path checked; no defect.
17. Poller leadership, hand-over, hidden-tab delivery, back-off and the 100-thread cap: nothing beyond F-16.
18. `usePendingReview` scope handling: nothing beyond F-42.
19. Reply timing and draft edit/delete conflicts (R175, R177, R178, R182, R184): implemented as ruled.
20. Resolve and Unresolve use GitHub's viewerCanResolve and viewerCanUnresolve: no defect.
21. `canSubmit`, `unreviewedFiles` and the acknowledgement key: match R187, R188 and spec 7.9.

### document-model (21)

1. Bare `a&#10;b`, `&#13;`, `&#xA;`, `&NewLine;` refusal as the ledger words it: not reproduced. Only whitespace before a line ending fails (F-22).
2. CRLF line mapping for paragraphs, lists, fenced code, front matter: correct.
3. Single BOM, BOM plus front matter, CRLF front matter: correct; `+++` TOML front matter renders as a paragraph, as on GitHub. [The doubled BOM is F-48.]
4. Tabs (tab-indented code, tab before a soft break): correct, nothing refused. [A tab before a decoded line ending is refused; see F-22.]
5. Footnotes (referenced, unreferenced, duplicate, in-table): map correctly; a hoisted nested definition maps to the outer one, which is too rare to report.
6. HTML blocks, comments, split details, tables, alerts, math, Mermaid, setext headings, lazy quotes: mapped as expected.
7. Prose line positions are estimates rather than exact: spec 8.6 allows approximation.
8. Quote runs missing for CRLF, quote and list paragraphs, escaped text: falls back to the block's range, which is conservative.
9. `coversText`, `collectQuoteRuns`, `drawnWeight`, `checkDocJson`/`checkDocMap`, `analyzeSource`, blank-line indexing: linear or budgeted.
10. `locateQuoteMatch` and `alignToSource` cost on one huge paragraph: bounded by the shared QuoteBudget.
11. Long single lines (500 KiB paragraph): parsed in 0.36 s.
12. 1 MiB of ordinary prose, headings, code, small tables: 0.5-1.3 s, inside the timer.
13. `MAX_DOC_DEPTH` 80 and `nestingWork` 2,000,000: not reachable by ordinary documents.
14. Page-side recount after the JSON round trip: no mismatch for any corpus or test document.
15. The parse timer could fire before a queued `parsed` message if the main thread blocks for seconds: speculative.
16. Recursive walks overflowing the stack on thousands of nesting levels: refused, which is right.
17. Referenced footnotes drawn in place, inline HTML as text, emoji shortcodes as typed: ledgered or specified.
18. CR characters kept in CRLF code block text: no visible difference.
19. Source view uses CommonMark-only colouring: cosmetic.
20. `shared/diff/hunks.ts` skipping zero-length patch lines: GitHub patches keep the leading space (ledger 178).
21. `shared/metadata.ts` anchor JSON cap against a 1,000-character CJK quote with a long path: handed to review-flow. [Not examined by review-flow; needs an owner.]

### spec-coverage (22)

1. Section 7.8 gutter click to comment works only in Source view: settled by R161.
2. Section 7.3 three-pane layout: the file list is a separate page; section 13 leaves structure to the builder.
3. Section 7.1 mode-1 Sign out does not itself wipe keys: R71, with the `vault-keys-remain` notice. [Conflicts with F-5: the Keys window never asks to erase, and the vault stays unlocked.]
4. `returnTo` carrying `/#/owner/repo/pull/n` in the login query string versus "private repo names never appear in request logs": ruled in Task 13; invocation logs are off.
5. Section 9.1.7 GET without Origin when Sec-Fetch-Site is same-origin: browsers omit Origin on same-origin GET.
6. Worker proxy with `minSpacingMs` 0: ruled in task-9-rulings.md; context for F-12 only.
7. Proxy error envelope `{ ok:false, error, requestId }`: ruled in Task 9; generic messages.
8. Trusted Types policy names differ from the spec: R91; spec-text update in F-29.
9. XSS corpus built from DOMPurify bypass classes instead of its test vectors: R229.
10. Images in comment bodies replaced by text: consistent with 9.1.13.
11. S9 and the splice module moved to M2: stated at the top of the plan.
12. S8 (Firefox, Safari) and S10 hardware rows still owner-to-run: recorded with Chrome results.
13. Sections 7.5-7.7, proposals, image paste, Mermaid editing, split view, unsaved-edits store: M2.
14. WAF, usage alert, Deploy button, custom domain: M3; mentioned in F-29.
15. check-deploy not run by `npm run deploy` or CI: script exists and is README step 6; polish.
16. Section 7.2 file list, removed/renamed handling, recent PRs cleared on sign-out: implemented. [True only for the app's own Sign out; see F-8. The file list loses later pages in GitHub mode; see F-1.]
17. Section 7.9 submit rules: implemented.
18. Sections 7.10, 7.11, 7.13, 7.14, 7.15, 7.16: implemented.
19. Sections 8.1, 8.4, 9.1.8-10: implemented.
20. Section 9.2 SECURITY.md contents, size cap, parse timeout, limiters: present. [SECURITY.md:23 accuracy is F-7.]
21. No "PAT", "OAuth" or "hunk" in user-facing copy: confirmed by grep.
22. Deep gateway, vault, sandbox, sanitizer and auth bugs: out of this pass's scope.

### tests-ci-docs (17)

1. Secrets in the repo: none; only fake fixtures and placeholders; `.dev.vars*` and `dist/` ignored.
2. Lockfile integrity: all entries from registry.npmjs.org with integrity; exact direct versions; wrangler and the vite plugin within the pins. [Floors are not enforced by a test: F-27.]
3. Install scripts: `.npmrc` sets `ignore-scripts=true`; README statement holds.
4. `vault/public/_headers.template` not served: `.assetsignore` lists it.
5. Stored GraphQL queries versus GitHub's schema: no invalid field found from memory; residual risk in F-13.
6. SECURITY.md versus spec 9.2/9.3: all topics present. [`SECURITY.md:23` is inaccurate: F-7.]
7. LICENSE: MIT present.
8. Actions pinned by commit SHA with least permissions: matches 9.1(14); SHAs not verified offline.
9. CI order (build, npm test, e2e): correct.
10. Duplicate CI runs on push and pull_request, no concurrency group: cost only (ledger 151).
11. `expectNoReports`' fixed 750 ms wait could miss a late report: too speculative.
12. `vault-handshake.spec.ts` launches Playwright's Chromium in every project: redundant, CI installs it.
13. XSS and Mermaid advisory corpora not running on WebKit: ruled R253; README says so.
14. Contract workflow exposes six real tokens to `npm ci` dependencies: workflow_dispatch only, scripts off, throwaway org.
15. `setup-github-app.mjs` and README step 5 match.
16. Rate-limit namespace ids 1001-1003 being placeholders shared account-wide: handed to the Worker/Cloudflare reviewer. [Not examined by gateway-auth; needs an owner.]
17. `ws` advisories: not re-checked without network; dev-only (ledger 396).

### ledger-triage (12)

1. Trusted Types still Report-Only on the app: enforcement is required before public launch, not for merging M1. [See F-29.]
2. In vault mode, Sign out leaves the vault unlocked for up to 8 hours unless the user confirms in the Keys window: R71's design; folded into the 693 answer. [Conflicts with F-5, confirmed Important.]
3. Worker-mode cross-tab account switch: deferred under 559 and 693. [Conflicts with F-6, confirmed Important.]
4. `logoutEverywhere` returning 204 when it revoked nothing: folded into LG-699. [Now F-7, together with GW-2.]
5. Ledger 457, 458, 459 (Source-view highlighting and timing): deferred. [457 is fixed in F-50.]
6. Ledger 520 (coarse-clock date budget): deferred.
7. Ledger 606 (compareHeads without a byte cap): fails closed.
8. Ledger 173 (vault bind cache holding raw tokens): no cross-origin exposure. [Touch with F-40.]
9. Ledger 203 (`serializeCookie` attribute injection): no untrusted caller; NaN maxAge impossible.
10. Ledger 396 and 480 (`ws` advisory): dev-only; production audit 0.
11. Ledger 696 (README placeholder deploy): transient, fails closed.
12. LG-669's mechanism was not verified directly because a scratch test file was not allowed; LG-455 and LG-456 were confirmed with a remark-gfm probe. [DOC-1's verifier ran the probe; see F-22.]

---


## After the PR opened: CI's first browser-test run (3 rulings, 2 deferred minors)

1. Ruling: R282 one CI time factor for the tests' own wall-clock limits — test/e2e/budget.ts budget(ms) = ms x RMD_E2E_TIME_FACTOR (unset, so 1, on the local gate; 2 in ci.yml; only 1 to 3 accepted); the app's own timers are never scaled, so tests that depend on one use inputs well inside it (R121 now 500 paragraphs; R101's two inputs nearest the parse timer accept R122's "too complicated" notice when it shows "Try again"); timing specs record their retry traces without DOM snapshots, which added up to 23 s to a traced R111 retry — CI measured 1.2–1.8 times this machine — cost if wrong: CI passes a phase up to twice its limit; the local gate still holds the exact limits.
2. Ruling: R283 Firefox "5,000 threads across 5,000 rules among 20,000 paragraphs" is fixme in Firefox and deferred to M2 (2.7–3.5 s on CI against 1.5 s; Chromium 0.8–1.2 s on the same runner; Firefox cannot be profiled on the dev machine); the README lists it — cost if wrong: Firefox readers of such files wait about twice the limit until M2.
3. Ruling: R284 R115's fragment-link scroll failed in Firefox in 4 of 5 CI attempts with no cause found from the logs; the test now prints the mouse events, their targets and the scroll positions when it fails, instead of the CI trace being downloaded — cost if wrong: Firefox CI stays red on R115 for one more run.

- minor (deferred): R122's parse timer allows 2 ms per KiB, but empty headings cost about 8 ms per KiB, so a 1 MiB file of "#" lines times out as "too complicated" even on the dev machine; a per-line allowance like F-51's would fix it (M2).
- minor (deferred): queued Mermaid diagrams keep their place after the reader scrolls past them, so a diagram scrolled to late in a long file waits behind them (diagrams the reader asks to draw no longer do) (M2).

## After the PR opened: a reviewer's finding on queued writes

A code reviewer on the PR found that in the vault, a write waiting its turn in the write limiter (writes go out a second apart) kept the key it was admitted with. A write queued before the reader locked the vault, or removed or replaced the key, still went out with the old key afterwards.

1. Ruling: R285 a queued write is sent only with the key it was admitted with — when its turn comes, the gateway asks for the owner's key again and refuses the write unless it is the same key, both before the write's own check (whose request must not go out with a key that is gone either) and after it, since that check asks GitHub first; nothing is awaited between the last check and the send. The wallet drops a saved key whose decryption spanned a lock or a new unlock. In the vault the refusal is answered as any call made while locked is ("locked"), or, when the key was replaced, "Your keys were locked or changed while this was waiting, so it was not sent. Try again." In the Worker (GitHub App sign-in) the key cannot change during a request, so the check always passes there — cost if wrong: a write is refused that could have gone out, and the reader has to send it again.

- minor (deferred): a saved key removed (not locked) during the few milliseconds the wallet spends reading and decrypting it can still be used by a write already at its turn; closing that needs a synchronous record of removals across vault pages (M2).
- minor (deferred, found in review, older than this change): a lock that lands while a memory-only key is being added (during the wallet's IndexedDB delete of any saved copy) leaves that key in memory after the lock; it takes adding a key in one vault page and locking in another at the same moment (M2).

## After the PR opened: the next CI browser-test run (three Firefox failures)

Chromium and WebKit passed everything on Linux. Three Firefox tests failed on every attempt.

1. Ruling: R286 Firefox "5,000 threads across 16,666 soft line breaks" is fixme in Firefox and deferred to M2 with R283 (5.7–6.5 s on CI against 1.5 s; Chromium 1.1–1.6 s on the same runner; Firefox 0.8–1.0 s on the other cases). Not profiled; the likely cause is the one R283 points to: all 5,000 earmarks go into one block with tens of thousands of children (here one paragraph of 33,331 nodes that also holds every highlight), and Firefox looks up the line that holds a child one line at a time when it adds, removes or places one, so the work grows with the square of the block's size. The page's own share is fixed: Rendered's estimate for each commented line no longer reads the paragraph from its start (lineToPos was quadratic within one paragraph: 0.34 s of this case on the dev machine, now under 5 ms). The README lists it — cost if wrong: Firefox readers of such files wait up to about four times the limit until M2.
2. Ruling: R287 (supersedes R284) R115's fragment link failed in Firefox because ProseMirror's mousedown leaves a caret in the link using Selection.modify, and Firefox scrolls that caret into view at its next frame, after the app has scrolled to the heading; the diagnostic log showed one scroll, to the link's line. After a plain click the caret now goes to the heading before the scroll; a selection the reader made, and Enter or Space on the link, leave the caret alone. Inferred from the Gecko source, not seen in Firefox, which cannot run on the dev machine — cost if wrong: R115 stays red in Firefox, and its log shows the scroll back again.
3. Ruling: R288 the F6 test reads the sandbox page's redirect from the page it lands on instead of waiting for the 307 response: Playwright's Firefox driver never reports a response for a redirect that a test route answered. The 307, its Location and its security policy are still checked in Chromium (the answer is built the same way for every browser); Firefox checks the redirect's address and where it lands — cost if wrong: a Firefox-only difference in how the redirect is answered would go unseen; production answers it the same way for every browser.

Also in this change, for every browser: placing 5,000 threads in one paragraph of 16,666 lines no longer re-reads the paragraph from its start for each line (0.34 s of the Chromium time, on the dev machine).

## After the PR opened: a reviewer's second finding on queued writes

With your own key, the app keeps a write queue of its own (writes a second apart, retried when GitHub asks for a pause). A write asked for while the vault held one account's key for an owner could wait there; if that key was replaced with another account's key meanwhile, the write ran as the other account. R285 did not cover it: a write is admitted in the vault only when it leaves the app's queue.

1. Ruling: R289 a write runs only as the account it was asked for as — with your own key, the pull request page hands what writes (the pending review, the comments, Submit review) a gateway that sends, with every write, the account whose key read what the page shows; it is made again only when that account changes, so every write of an action, each write of a submit included, carries the account shown when the reader acted (the way GitHub App sign-in sends the user id the page was loaded for). Reads go with whatever key the vault holds; a write built on a read answered with another account's key names an account that key does not belong to, and is refused. After a key change the page keeps showing what the old account read, its pending review included, until it has been read again, and its writes keep the old account until then. The vault lists, for each owner, the account whose key it uses (a memory copy over a saved key, as it uses them). The app and the vault speak port message version 2, so builds from either side of this change fail at the handshake, shown as the vault being unavailable, rather than leaving writes unanswered or refused. The app's write queue passes the account on and adds none of its own. The vault reads the owner's key and its account together, refuses a write that names no account or another one before anything is sent ("Your keys were locked or changed while this was waiting, so it was not sent. Try again."), and admits the write only with the key it read; R285 then holds it to that key until it is sent. Reads need no account. The account is checked as the vault stores logins (1 to 100 characters), since older and company-managed GitHub logins fall outside today's sign-up rule. The write queue and its shared budget are unchanged — cost if wrong: a write made just after a key change, before the page has been read again with the new key, is refused once and the reader sends it again.
- minor (deferred to M2, found in review): when two Keys pages save a key for one owner at the same moment, a saved key and a memory copy of another account's key can both remain. The vault uses and lists the memory copy, so the Keys screen shows it as "this session only", and its Remove or Replace also deletes the saved key without naming that account; after Lock the saved key is the one listed again. Fix: keep one copy per owner when a memory copy is received.

## After the PR opened: CI runs stopped part way

Both CI runs on 8d02018 (push 49191245514 and pull request 49191247269, on separate runners) ended part way through the browser tests with exit code 143 (SIGTERM), 19 and 24 minutes in, 6 minutes apart, during different tests. Nothing in the log says why: no time limit was reached (the job allows 90 minutes; the run on 3349f78 took 22 minutes for the same work), there was no cancel and no browser crash, and the failure-only upload and the checkout's clean-up were skipped, as when a runner is stopped from outside. The list reporter keeps failure details for its closing summary, so the attempts that failed before the stop (R126's Source view in Chromium and Firefox, R111 math chips in Firefox, the 780 KB CJK fence once at 2 minutes in Chromium) left no message; each passes locally.

1. Ruling: R290 CI keeps evidence when a run is stopped part way — on CI a second reporter (test/e2e/print-failures.ts) prints every failed attempt as it ends, retries included; the browser-test step prints the runner's memory, swap and load once a minute, and when it fails or is sent SIGTERM it prints memory, the largest processes by name and any out-of-memory kill from the kernel log; the traces and screenshots are uploaded when the job is cancelled as well as when it fails. No test or limit changes until a run shows a cause — cost if wrong: if the stops come from memory on the runner, one more run is spent finding that out before the fix.

## After the PR opened: a review sent after new commits arrived while it waited

1. Ruling: R291 a review is sent only on the head the reader saw — Submit review's head check (expectedHeadOid against the pull request's head) ran when the request was admitted, before it waited its turn behind other writes; with your own key the vault's one queue is shared by every tab, so a push during that wait went unchecked and an Approve could land on commits the reader never saw. The pull request is now read again when the submission's turn comes (after the key check, R285), and a moved head answers head_moved, which Submit review already handles by showing the new commits and waiting for "I've seen these". Other writes keep the check at admission: a pending review created on a head that has just moved is still caught by this check when it is submitted — cost if wrong: one more read of the pull request per submitted review.
- minor (deferred, found in review, older than this change): a check made when a write's turn comes (the reply timing check, the draft ownership check, and now this read of the head) that GitHub answers with a rate limit refuses that write, but does not pause the writes queued after it the way a rate-limited write does; they go out and meet the same limit.

## After the PR opened: a table that ran Firefox out of memory

1. Ruling: R292 the tables of a document's HTML previews share a budget of 1,200,000 grid slots; a block whose tables would pass it shows its source — CI's e2e step was stopped part way on 8d02018 and 33f106c, and R290's report named the cause: the kernel's out-of-memory killer took a Firefox page at 15.5 GB as the next test opened R129's 624 cells spanning 1,000 columns and 65,534 rows, which no CI run had reached in Firefox before (an earlier failure in the serial file had always skipped it). Firefox makes a cell-map entry for every slot a cell spans and WebKit a grid of rows times columns, both with rowspan as written even past the last row, so one such cell is 65 million slots; the clearance never looked at spans. A table's grid (its rows, rowspans included, times its widest row, counting the rowspans from above) now counts against the budget, which is the widest colspan table the e2e previews (1,175 cells spanning 1,000 columns in one row, about all one block holds) with a little room; R129 (allowlist #1) now expects the source, and a new test previews one cell spanning the whole budget in every browser. The spans are read as the page will read them: after the trim DOMPurify applies to every attribute (String.prototype.trim also removes non-ASCII spaces, so a span written after a no-break space reached the page whole while the first count read it as 1; review found this), then by the HTML standard's rules (colspan 1 to 1,000, rowspan up to 65,534, 0 to the end of its group and at least two rows, as Firefox counts it) — cost if wrong: a hostile or very unusual table is shown as its source instead of previewed; an ordinary table uses a few thousand slots.
- [Fixed after the PR opened by R294: the comment bodies on a page share their own table budget, the size of a document's.] important (deferred, found in review, older than this change): comment bodies (src/review/ThreadCard.tsx) are drawn from GitHub's HTML through sanitizeHtml with only a 4,096-tag cap, so a pull request comment of about 20 cells spanning 1,000 columns and 65,534 rows can take a Firefox tab the same way. It needs its own budget (per comment or per page), so it is not part of this change.
- minor (deferred, found in review, not measured): WebKit splits a wide column by inserting a slot in every row, so its layout time can grow as rows times columns times splits within the slot budget (a 1,000-column rowspan over 600 rows, then rows of 990 cells). Memory stays bounded; no browser run has measured the time.
- minor (not fixed, older than this change): each run had first tries that failed and passed on retry: R126's "60 lines of 797 empty links" in Chromium and Firefox (the notice instead of the document) in one, R115's 750-cell table in Chromium and R111's 40,000 Mermaid fences in Firefox in the other. They are timing tests that flake under CI load.

## After the PR opened: a review thread longer than one read

Each review thread was read as its first 100 comments (`comments(first: 100)` in RMD_listThreads), so in a thread of more than 100 the newest replies, the reader's drafts among them, were left out, and an older reply was shown as the latest (a reviewer's finding on queries.ts). The live digest also counted only the 100 read against GitHub's total, so such a thread looked changed at every poll.

1. Ruling: R293 a thread is read as its first comment and its latest 100, and its card says how many replies between them are only on GitHub — RMD_listThreads asks for `firstComment: comments(first: 1)` and `comments(last: 100) { totalCount }`; the decoder puts the first comment before the latest when it is not among them, and sets `skippedReplies` to GitHub's total less the comments read (only when above 0; a thread without the total is refused, not read as complete). Every count of a thread's comments (the file list, the live digest, earmarks, the File comments and Outdated groups) adds the skipped replies, so the digest matches GitHub's `totalCount` and a long thread is no longer read again at every poll. After the first comment the card says "N older replies aren't shown here. Open on GitHub"; the link goes to the thread's first comment on the pull request page (`#discussion_r` and GitHub's number for the comment, `fullDatabaseId`, kept only as digits), which shows the thread even when GitHub keeps an outdated thread off the Files page; without the number it goes to the Files page. The note for a comment too long to show now links to that comment the same way (it went to the Files page; found in review). The first comment holds Review-MD's anchor and the thread's draft state; the newest replies hold what is being discussed and the reader's drafts. Paging a thread's comments would need an operation that takes a thread ID, and with it an ownership check for that ID in GitHub App mode. Checked against GitHub: the query runs on this repository's pull request #2 and its answer decodes. — cost if wrong: in a thread past 101 comments the replies between are read on GitHub; an operation that pages them can be added later.

## After the PR opened: a table in a pull request comment

R292's review found that comment bodies, GitHub's HTML drawn in the cards beside the document, had no table budget, only H3's 4,096-tag cap (R272): a comment of about 20 cells spanning 1,000 columns and 65,534 rows could take a Firefox tab the way R129's input did.

1. Ruling: R294 the comment bodies on a page share a table budget the size of a document's (1,200,000 grid slots); a body whose tables pass what is left is shown as its text — the grid count moved from the parse worker to src/doc/table-grid.ts, which reads a tree through a small adapter, so a document's previews (parse5's tree, in the worker) and comment bodies (the tree DOMPurify returns, before the card appends it) are counted by the same code. A body takes its slots when it is drawn and gives them back when it is drawn again (just before the new drawing replaces the old one, so a refreshed comment far from view keeps its share until then), when its comment turns too long to show, and when its card leaves the page; a body past what is left is shown as its text, as one past the tag cap is. Bodies are drawn as their cards come near the view, so which one falls back depends on the order they are drawn. The comments' budget is separate from the document's: the document's previews are cleared before the comments load, and one shared budget would let a hostile comment turn the document's tables into source, or a large document table turn the comments' tables into text. Review (3 lenses and a check of each finding) found no defect in the code; it found that the card tests could not tell a share given back too early or twice from the right behaviour, and the test now fails on both. — cost if wrong: a pull request whose comments hold very large tables shows the later ones as text; a page can lay out at most about twice one budget (R292's e2e previews one whole budget in every browser).
