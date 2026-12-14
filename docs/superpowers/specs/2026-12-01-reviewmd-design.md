# Review-MD design

Date: 2026-12-01
Status: approved by the owner, 2026-12-02. Implementation plan: `docs/superpowers/plans/2026-12-02-reviewmd-m0-m1-review-tool.md` (M0 + M1).
Inputs: owner conversation (2026-12-01); research workflow `wf_4a9b4de3-001` (GitHub API, sign-in, editor, security, Cloudflare; load-bearing claims re-verified); design check workflow `wf_fd314332-735` (builder check, adversarial security review, requirements trace).

## 1. Intent

LLMs now write a lot of documentation, and product managers, designers and engineers share those Markdown documents as GitHub pull requests. GitHub's review interface is poor for prose: you can read the rendered Markdown, or you can leave line comments on the raw source, but not both at once.

Review-MD is a review surface that wraps GitHub's own review features. You sign in with GitHub, paste a PR link, and every Markdown file in that PR opens as a rendered, editable document with the PR's review comments pinned in a right-hand margin beside the text they refer to, the way Google Docs shows comments. Every comment, reply, suggestion, resolve, commit and review that Review-MD makes is a normal GitHub action, so people who stay on github.com see all of it.

The owner wants it as a public repo of their own, shared two ways: a hosted copy they run (people click a link and sign in) and the open-source code that any team can deploy for itself.

## 2. Who it is for

- **Reviewers who are not engineers** (PMs, designers): they read and comment on a document, propose wording changes, and approve. They should never need to see raw Markdown unless they want to.
- **Authors** (often engineers or PMs who generated the doc with an LLM): they read the feedback in context, accept proposed changes, edit directly and commit.
- **Self-hosting teams** who will not trust a third party's server or code with GitHub access.

## 3. Goals, non-goals, anti-goals

### Goals
1. Review the Markdown files of any PR the user can reach, rendered, with comments beside the text.
2. Every action maps to a real GitHub object, readable on github.com without Review-MD.
3. Edit in place and commit to the PR branch (when the user can push), or propose the change for the author.
4. Keep the user's GitHub access as safe as the design can make it, and let users choose how much they trust the host.
5. Anyone can deploy their own copy from the public repo with one command.

### Non-goals (v1)
- Live co-editing (several people typing in one document at once).
- Phone and tablet layouts. Desktop browsers first.
- Non-Markdown files in the PR. They are listed, not shown; section 7.9 covers what that means for Approve.
- MDX.
- Creating PRs or branches. Review-MD works on an existing PR.
- GitHub Enterprise Server and GHE.com. github.com only in v1; API and OAuth hosts are configuration so this can be added later.
- Uploading images into comments (GitHub has no public API for it).

### Anti-goals (would make it a failure even if it works)
- **Noisy diffs.** Saving an edit must not reformat lines the user did not touch (acceptance criterion in 8.6).
- **A Review-MD-only format.** Anything Review-MD writes to GitHub must still read sensibly on github.com.
- **A pile of user secrets or documents on the server.** The hosted server stores no tokens, documents or comments, and logs none of them.
- **Surprise commits.** No commit ever happens without an explicit confirmation in the UI.

## 4. Decisions made with the owner

Settled in conversation on 2026-12-01.

| Topic | Decision |
|---|---|
| Distribution | Hosted copy run by the owner **and** a public repo others can deploy. |
| Editing model | **One mode.** The user types directly in the rendered document. When there are unsaved edits, **Commit…** and **Propose change** buttons enable. |
| Commit confirmation | Every commit opens an "are you sure" dialog. It is **an in-page dialog** (owner's choice over a separate confirmation window; the accepted residual risk is in 9.3). |
| Editing outside the PR's changes | Allowed. When the user starts typing on a line the PR did not change, an inline warning appears. |
| Proposed changes | Shown highlighted in the document (old text struck through, new text marked, tinted background). |
| Comment earmarks | Every line with a comment gets a yellow mark in the margin; the commented text gets a light yellow highlight. |
| Comment delivery | Comments are held as a GitHub pending review and sent together with a **Submit review** button (Comment / Approve / Request changes). |
| Sign-in | Two options, both offered: (1) **Your own key**: the user's own GitHub token, encrypted and kept only in their browser, never sent to the Review-MD server; (2) **Sign in with GitHub** through a GitHub App. |
| Remembering your own key | **Unlock with a passkey** (Windows Hello, Touch ID, a security key) once per session, falling back to a passphrase where the browser cannot. "This session only" is also offered. |
| GitHub App vs OAuth App | GitHub App (narrow permissions, expiring tokens), accepting that it must be installed on each account that owns a repo. |
| Editor | Full WYSIWYG, saving only what the user changed so untouched lines stay byte-identical. |
| Hosting | Cloudflare **Free plan on a domain the owner owns**, with a usage alert; move to Workers Paid (about $5/month) if usage approaches the limit. |
| Testing GitHub behavior | The owner will set up a **test GitHub org and one machine account**, so undocumented behavior is tested against real accounts before features depend on it (section 10). |
| Other features (original request) | Copy/paste, images, view/edit Mermaid, rendered/source/split views, replies, resolve, show/hide resolved, Approve/Request changes, multiple Markdown files per PR, dark/light mode, @mentions, comments aligned with the text on scroll. |

## 5. Constraints

Verified against current documentation and live probes on 2026-12-01. "Spike" marks undocumented behavior that is tested before the feature depending on it is built (section 10).

### GitHub
- **Line comments through the API only land inside the PR's diff hunks** (changed lines plus their context lines), and a multi-line range must start and end in the same hunk. Anything else must be a file-level thread (`subjectType: FILE`). GraphQL returns `thread: null`, not an error, for an invalid line.
- **GitHub's web UI has allowed comments on unchanged lines since 2025-09-25; the API does not.** Review-MD will receive such threads and must place them, but cannot create them.
- **Drafts are GitHub's pending review.** A user has at most one pending review per PR. It is stored on GitHub and visible only to its author. Adding drafts one at a time is GraphQL-only (`addPullRequestReviewThread`).
- **Replies while a review is pending** probably join that review (spike S1).
- **Which commit new draft threads anchor to after the head moves** is undocumented (spike S2).
- **Resolve and unresolve are GraphQL-only.** Only the PR author and people with write access can resolve.
- **`createCommitOnBranch`** makes one atomic, GitHub-signed commit across several files (binary allowed), with `expectedHeadOid` as a conflict check. No size limit is documented (spike S7).
- **A PR author cannot Approve or Request changes on their own PR.**
- **Write gating:** `viewerCanEditFiles`, branch protection (`refUpdateRule.viewerCanPush`) and rulesets (`Ref.rules`: required signatures, path, extension and size restrictions). A rejected commit is the final word.
- **Limits:** the file list caps at 3,000 files; `patch` is missing for very large or binary files (file-level comments only); content creation is capped at about 80 requests per minute and 500 per hour and should be serialized about a second apart; conditional GETs that return 304 do not count against the rate limit; comment bodies are capped at 65,536 characters.
- **`api.github.com` supports JSONP** (`?callback=`) on GET requests, which matters for the proxy (9.2).

### Sign-in
- **"Sign in with GitHub" needs a server:** GitHub's token endpoints send no CORS headers, and the web flow requires the client secret.
- **GitHub App user tokens** last 8 hours. Refresh tokens last 6 months, are single-use, and using one kills the old access token immediately. Expiry is an app setting a self-hoster could turn off.
- **A GitHub App can write only on accounts where it is installed;** it can read public repos without installation. Repo admins can install it themselves only if it asks for no organization permissions.
- **Fine-grained tokens each cover one owner** (a user or an org), cannot write to public repos the user is not a member of or as an outside collaborator, and may need org approval. The docs conflict on whether they can read another owner's public PR through GraphQL (spike S4).
- **`api.github.com` allows CORS with an `Authorization` header**, so "your own key" needs no server.

### Security
- **CSP cannot stop a stolen token from leaving:** the page must be allowed to talk to `api.github.com`, and no directive restricts top-level navigation. The real controls are preventing script injection and keeping tokens out of the page that renders untrusted content.
- **A non-extractable WebCrypto key stops a key from being exported, not from being used.** Stored beside the ciphertext, it gives no protection against a copied browser profile or disk. Real at-rest protection needs a secret from the user: a passkey (WebAuthn PRF) or a passphrase. Browser support for PRF on each platform is a spike (S10).
- **Mermaid has a steady stream of security advisories,** and its built-in "sandbox" mode still parses diagrams in the host page. Milkdown below 7.21.3 and prosemirror-view below 1.42.3 had script-injection bugs (link hrefs, paste).

### Cloudflare (Free plan)
- 100,000 Worker requests a day, counting requests the Worker rejects. Over the limit, `/api` returns errors until midnight UTC. 10 ms of CPU per request. Static assets are free and unlimited.
- **Static assets are matched by path before the Worker runs, for every hostname routed to that Worker.** A second hostname on the same Worker would serve the whole app, which is why the vault is its own deployment (8.3).
- `_headers` applies only to static assets; Worker responses set their own headers. A WAF rate-limiting rule (one on the Free plan, custom domains only) runs before the Worker and so protects the quota.
- `workers.dev` subdomains are separate sites per account, but Workers on the same account subdomain are same-site, so cookies must be host-only and CSRF checks must not rely on SameSite alone.

## 6. Approaches considered

### Distribution
- **Hosted copy plus public repo (chosen by the owner).** A PM just clicks a link; teams that will not trust the hosted copy deploy their own.
- Public repo only: nothing to run or protect, but non-engineers cannot just try it.

### App type
- **GitHub App (chosen by the owner).** Narrow permissions and 8-hour tokens. It must be installed on each account that owns a repo before anyone can write there.
- OAuth App: works on any repo the user can access, but needs read/write on every private repo the user can see, and many orgs block it until approved anyway.

### Where the GitHub key lives
- Key in the app's own browser storage, calling GitHub directly: one script-injection bug in rendering other people's content steals a reusable key.
- **Sealed in an encrypted HttpOnly cookie, with calls proxied by the Worker** (chosen for "Sign in with GitHub"): the page cannot read the key, but users trust the host.
- **Kept in a separate small "vault" site in the browser, never sent to the host** (chosen for "your own key"): the page that shows untrusted content never holds the key (8.3).

### Unlocking a remembered key
- **Passkey, with passphrase fallback (chosen by the owner).** Real protection if the laptop or profile is stolen; one tap per session.
- Passphrase only: works everywhere, more typing.
- No unlock step: convenient, but makes no at-rest claim.

### Commit and approve confirmation
- Separate small confirmation window on the vault's origin: a hostile document can never commit or approve without the user, at the cost of an extra window.
- **In-page dialog (chosen by the owner).** Smoother. Its protection depends on the page never being compromised; 9.3 limits what a compromised page could do.

### Editor (chosen by the owner: full WYSIWYG)
- **A. Full WYSIWYG with splice saving (chosen).** The document always looks finished; only what changed is rewritten on save.
- B. Live preview over the Markdown text (Obsidian-style): lossless and simpler, but raw `**` and `#` appear while typing.
- C. Click a paragraph to edit it: simple, but clunky; selection and paste across paragraphs break.

### Editor library (my call)
- **Milkdown** (`@milkdown/kit` + `@milkdown/react`, MIT). ProseMirror plus remark: Markdown parsing with exact source offsets and configurable serializing. Upstream merged top-level block source preservation on 2026-12-01 (PRs #2557, #2558, #2560), which is approach A's core. Not its Crepe preset, which pulls in Vue, is heavy, and renders Mermaid in the host page.
- Tiptap v3: its Markdown support is Beta, with no source positions and no serializer style options.
- Raw ProseMirror with a remark bridge: the fallback. Review-MD's splice module does not depend on the library.

## 7. Product behavior

### 7.1 Sign-in
The sign-in page offers both modes, each with one plain sentence about who can see the key.

**Your own key.**
- All key handling happens in vault-origin UI: a small Review-MD "Keys" window or panel whose address is the vault's (for example `vault.<domain>`). This covers pasting a token, setting up a passkey, unlocking, and choosing storage. The app itself never shows a token field. Users are told that Review-MD only ever asks for a key at the vault's address.
- Review-MD links to GitHub's token page pre-filled with: the PR's owner, selected repositories, Contents read/write, Pull requests read/write, and a 30-day expiry. A **comment-only** variant (Contents read, Pull requests read/write) is offered for people who review but never commit.
- The vault checks the pasted token against the PR and explains failures plainly ("this org may still need to approve your token").
- Each fine-grained token covers one owner, so the vault keeps one per owner and picks the right one for each PR, showing which GitHub identity is in use for each.
- Only fine-grained tokens (`github_pat_`) are accepted by default. Classic tokens sit behind an "advanced" option with a clear warning and are kept for the session only unless the user opts in. They exist for what fine-grained tokens cannot do: outside collaborators and drive-by open-source reviews.
- **Storage:** "Remember on this device" (the default) wraps the key with a passkey: Windows Hello, Touch ID or a security key, once per session. Where the browser cannot use a passkey this way, it falls back to a passphrase. "This session only" keeps the key in memory.

**Sign in with GitHub.**
- One click, then GitHub's consent screen.
- If the app is not installed on the PR's owner, a public PR opens read-only with a banner ("Review-MD isn't installed on *acme* yet") and an Install or Request button. A private PR cannot be opened until the app is installed, and the page says so.

**Sign out** wipes the stored keys (mode 1), or retires and revokes the GitHub App tokens (mode 2, 9.8). It also clears unsaved edits and recent PRs for that user. **Sign out everywhere** (mode 2) revokes Review-MD's authorization on GitHub entirely.

### 7.2 Opening a PR
- The user pastes a PR link (`https://github.com/o/r/pull/n`, with or without trailing paths) or `o/r#n`. The open PR lives in the URL fragment (`#/o/r/pull/n`), so private repo names never appear in request logs.
- Review-MD lists the PR's Markdown files (`.md`, `.markdown`) with comment counts:
  - Removed files are listed but cannot be opened.
  - Renamed files show their new path.
  - Other files are listed as "not shown in Review-MD".
- Recent PRs are remembered per user, locally, and cleared on sign-out.

### 7.3 Layout

```
┌ Review-MD · acme/docs #42 "Onboarding spec"  ● 2 unsaved      [◐]  [Submit review (3) ▾] ┐
│ Files          │ Rendered | Split | Source                     │ Comments  ☐ Show resolved │
│ ▸ spec.md   2 ●│ ▸ File comments (1)                            │                           │
│   faq.md    1  │ # Onboarding                                   │                           │
│   old.md  (del)│▌New users land on the ░welcome page░ … ────────┼─ @maya: Is this the old  │
│                │                                                │   page?  Reply… · Resolve │
│                │ ┌──── mermaid diagram (click to edit) ───┐     │                           │
│                │ └────────────────────────────────────────┘     │                           │
│                │▌Sign-up takes ~~5~~ 3 steps. ──────────────────┼─ Suggested change        │
│                │                                                │   @dev · Accept · Dismiss │
│                │  ⚠ This line isn't part of this PR.            │                           │
│                │ ────────────────────────────────────────────── │                           │
│                │  2 edits in spec.md     [Propose change] [Commit…]                         │
└──────────────────────────────────────────────────────────────────────────────────────────┘
▌ = yellow earmark   ░ = yellow comment highlight   ~~5~~ 3 = proposed change (red strike / green insert)
```

### 7.4 Views
- **Rendered:** the WYSIWYG editor.
- **Source:** a code editor (CodeMirror 6) over the exact Markdown. It is editable, with the same Commit and Propose flow, and is the escape hatch for anything WYSIWYG cannot edit faithfully.
- **Split:** editable source on the left and a live rendered preview on the right, with synced scrolling. The rendered side is a preview, not a second editor.
- **The comment margin, earmarks, comment highlights and proposed-change highlights appear in all three views.** In Source view, cards align to source lines and earmarks are gutter marks.

### 7.5 Editing (one mode)
- The user types directly in the document. Any line can be edited.
- **When the user starts typing on a line the PR did not change** (a line outside the PR's added lines), an inline warning appears once per block: "This line isn't part of this PR. Committing will change it anyway; proposing will post it as a file comment."
- Unsaved edits survive a reload (8.4).
- Once there are edits, a bar shows "N edits in *file*" with **Propose change** and **Commit…**. **Commit…** is disabled, with the reason on hover, when the user cannot push (no access, branch rules, read-only PR states in 7.16, app not installed).
- **Discard edits** reverts to the PR's version.
- **Content WYSIWYG cannot edit faithfully** appears as a labeled chip that opens its source for editing, and is saved byte-for-byte unless edited. This covers raw HTML blocks, math and front matter.
- **Paste:**
  - Rich text from Google Docs, Word or web pages is converted to the Markdown the document supports (headings, lists, emphasis, links, tables, code), and other formatting is dropped.
  - Plain text that looks like Markdown is parsed as Markdown. **Paste as plain text** (Ctrl/Cmd+Shift+V) inserts it literally.
  - Images in pasted content follow 7.12.

### 7.6 Proposing changes
- On **Propose change**, Review-MD splits the edits into contiguous changed line ranges:
  - **A range inside one diff hunk** becomes a GitHub suggestion (a ```` ```suggestion ```` block replacing those lines), added as a draft to the pending review. The fence is longer than any backtick run in the replacement (spike S6).
  - **Any other range** becomes a file-level draft comment carrying Review-MD proposal metadata (8.5). On github.com it reads as a normal comment with an old/new diff block.
- The edits then leave the document and reappear as highlighted proposed changes: old text struck through in red, new text in green, on a tinted background. GitHub suggestions replace whole lines, so Review-MD shows a word-level diff within them.
- **Accepting** (anyone who can push):
  - **Accept** first re-fetches the comment and refuses if it changed since it was displayed. It then shows a source-level diff that calls out:
    - every changed link or image URL as "old host → new host", with internationalized hosts shown in punycode;
    - any change to a reference definition, inline HTML or front matter;
    - bidirectional, invisible or entity-encoded control characters.
  - Applying puts the change into the document as an unsaved edit; several can be accepted before one commit. After the commit, Review-MD resolves the accepted threads.
- **Dismiss** resolves the thread without applying it.
- **Outdated proposals** (the original text no longer matches) are shown greyed, labeled "outdated", and cannot be applied automatically.
- **Inconsistent proposals** (hidden metadata that disagrees with the visible diff, 8.5) are labeled "inconsistent" and cannot be applied.
- **Proposals from people with no association to the repo** (first-time contributors, non-members of public repos) are collapsed behind a click.
- Proposals to agent-instruction files (`AGENTS.md`, `CLAUDE.md` and the like) carry a warning that they steer AI tools.
- Images cannot be part of a proposal in v1.

### 7.7 Committing
- **Commit…** always opens the in-page confirmation dialog. It shows:
  - the branch;
  - each changed file with its exact line diff, and changed URLs called out as in 7.6;
  - an editable commit message, defaulting to `docs: update <file> via Review-MD`, with newlines removed from generated parts and an "Add Signed-off-by" checkbox that is on when the repo has a DCO check;
  - a warning for lines outside the PR;
  - a warning for open comments on lines being changed ("2 comments will become outdated").
- Branch names and file paths in the dialog are shown with bidirectional and invisible characters made visible.
- **Confirm** makes one commit with `createCommitOnBranch`, holding every edited file and any pasted images, against the head the user edited.
- **If the branch moved since the user started editing**, Review-MD fetches the new head, re-applies the edited blocks on top, and shows the dialog again, this time listing the upstream commits, authors and files it is stacking on. If an edited block also changed upstream, the user chooses which version to keep.
- **If GitHub rejects the commit** (branch rules, required signatures, path or size rules), Review-MD shows GitHub's reason and keeps the edits.
- After committing, Review-MD reloads the file and threads.
- **What a commit can touch is enforced by the gateway, not just the UI (9.2):**
  - the PR's head branch only;
  - the PR's changed Markdown files (never under `.github/workflows/`, never symlinks);
  - new images under `<doc folder>/images/`.

### 7.8 Comments, earmarks and the margin
- To start a comment, select text and click **Comment**, or click the earmark gutter beside a line.
- **Review-MD anchors its own comments to the exact text selected.** It writes a small hidden anchor (8.5) holding the quoted selection and its line.
  - **Selection inside one diff hunk:** posted as a normal GitHub line comment on those lines.
  - **Selection anywhere else:** posted as a file-level comment, beginning with a visible quote of the selected text so github.com readers know what it refers to. The quote is a fenced code block inside a block quote, so the selected text shows exactly as written (no Markdown in it is drawn).
  - Review-MD places both kinds beside the exact phrase.
- **Threads started on github.com** highlight their whole line range. For a one-line paragraph, that is the whole paragraph.
- **Every line with a visible thread gets a yellow earmark.** Drafts get an outlined earmark, outdated threads a grey one. Earmarks carry an icon so color is not the only signal.
- **Show resolved** controls whether resolved threads, and their earmarks, are visible.
- **Thread cards sit in the right margin**, aligned with their text in the same scroll container, and stack when they would overlap. Clicking a card highlights its text; clicking highlighted text focuses its card. Next/previous buttons and keyboard shortcuts move between threads.
- **Placement:**
  - Line threads go beside their line.
  - Anchored threads go beside their phrase, or beside their line when the phrase has changed.
  - File-level threads without an anchor go in a **File comments** group at the top of the document, which has its own earmark.
  - Threads whose line no longer exists go in an **Outdated** group.
- Comment bodies come from GitHub's own HTML (`body_html`) through the sanitizer (9.2), so formatting, @mentions and emoji look the way GitHub shows them.

### 7.9 Review drafts and submitting
- New comments, suggestions and proposals are drafts in the user's pending review. If one already exists (for example, started on github.com), Review-MD adopts it.
- The pending review is created against the exact head commit the user is viewing.
- Drafts can be edited and deleted until submitted.
- **Submit review (N)** opens a panel with a summary box and the choices Comment / Approve / Request changes. A summary is required for Request changes. The author sees only Comment.
- Before submitting, Review-MD re-reads the PR's head:
  - **If the head moved**, Approve and Request changes are blocked until the user has seen the new commits (listed with authors and files).
  - **If the PR contains files Review-MD did not show** (non-Markdown, too large, binary, or opened in coarse mode), Approve requires ticking an acknowledgement that lists them: "Approving also approves 3 files you have not reviewed here."
- **Discard review** deletes all drafts after a confirmation.
- **Replies:**
  - While a review is pending, replies become drafts sent with it, and the reply box says so (subject to spike S1).
  - With no pending review, a reply posts immediately.
- **Resolve, unresolve and commits act immediately; they are not part of the batch.**
- @mentions inside drafts notify people only when the review is submitted, and the composer says so.

### 7.10 @mentions
Typing `@` in any comment or reply opens an autocomplete. Its candidates, in order:
1. PR participants: the author, reviewers, requested reviewers, commenters and assignees.
2. The repository's assignable users (GraphQL `assignableUsers`; permission confirmed in spike S3).

Typing filters the list. Choosing a name inserts `@login`. Mentions are plain GitHub mentions, so GitHub sends the notifications.

### 7.11 Resolving
- **Resolve** and **Unresolve** act immediately.
- They are shown only to people GitHub lets resolve: the PR author and people with write access. Everyone else sees why they cannot.

### 7.12 Images
- **Pasting or dropping an image into the document** (only for users who can commit) adds the file to the next commit at `<doc folder>/images/<doc-name>-<short-hash>.<ext>` and inserts a relative link.
  - Review-MD checks the file's real type from its bytes (PNG, JPEG, GIF or WebP only), re-encodes it to strip metadata, and caps its size at a limit set by spike S7.
  - **If the repo stores images with Git LFS** (per `.gitattributes`), image paste is turned off with an explanation.
- **Showing images:**
  - **Relative images:** the path is clamped to the repo root, resolved to a file in the PR's head commit, and fetched by its content hash from the same repo, so private repos work. Raster images are checked by their bytes before display. SVG images go through the sanitizer's SVG profile and are shown as `data:` images, never as blob URLs.
  - **External images** are shown through GitHub's own image proxy (camo). Review-MD gets the proxied addresses by asking GitHub to render the document (`POST /markdown`), so viewers' IP addresses never reach arbitrary hosts. Anything not mapped shows a placeholder with a link to open the original in a new tab.
  - Each document shows at most 200 images, loaded lazily as they scroll into view and cached by content hash.

### 7.13 Mermaid
- A ```` ```mermaid ```` block renders as a diagram. Clicking it opens an editor with the source beside a live preview that updates as you type. Errors are shown, and the last good diagram stays visible.
- Rendering happens in isolated frames (9.2): one per diagram per document, created lazily, never reused across documents or PRs. Diagram frames are inert and cannot take keyboard focus. The source editor itself is part of the app.
- A document shows at most 50 diagrams; the rest show their source with a "render" button.

### 7.14 Theme
Light, dark or follow the system, stored locally. Diagrams follow the theme.

### 7.15 Live updates
- **While a tab is visible,** one poller (shared across all Review-MD tabs in the browser) checks the PR about every 30 seconds. In mode 2 it uses one GraphQL query per check, plus cheap conditional REST requests where those can detect change.
- New comments and resolution changes appear in place.
- **If the PR's head moved,** a banner says so. Unsaved edits are kept and re-applied at commit time (7.7).
- **After 10 minutes with no user activity,** polling stops until the tab regains focus.

### 7.16 PR and repo states
- **Merged or closed PRs:** read-only for edits; comments still allowed.
- **Locked conversations:** no new comments for non-collaborators.
- **Archived repos:** read-only.
- **Deleted head branch or fork:** no edits.
- **Draft PRs:** behave normally.
- **Fork PRs:** edits work only where GitHub allows them (spike S5). Otherwise Commit… is disabled with the reason, and Propose still works.

Read-only states are shown in a banner with the reason.

### 7.17 Accessibility
- Every control is reachable by keyboard.
- Thread cards, earmarks and proposed changes have screen-reader labels.
- Highlight colors meet contrast requirements in both themes.

## 8. Architecture

### 8.1 Shape
- **Two Cloudflare Workers from one repo, deployed together by one command:**
  - **App** (`<domain>`): the React + TypeScript single-page app, the Mermaid sandbox page, and `/api/*`.
  - **Vault** (`vault.<domain>`): only the vault's own page, script and keys UI. Nothing else is deployed to it, so the app's pages can never be served on the vault's origin. A deployment test requests `/`, `/index.html`, `/sandbox/mermaid.html` and `/assets/*` on the vault host and expects 404.
- Built with the Cloudflare Vite plugin v1 and Wrangler 4.
- Static assets carry security headers from `_headers` and cost no Worker requests. App Worker code runs only for `/api/*`:
  - GitHub App sign-in, refresh and sign-out;
  - the GitHub proxy for mode 2;
  - `/api/config`.
- **No database, no KV, no Durable Objects.**
- **Hosted copy:** the owner's custom domain, Cloudflare Free plan, routes failing closed, a WAF rate-limiting rule on `/api/*`, and a usage alert well below the daily quota.
- **Self-hosters:** `workers.dev` works, as two Workers. The README warns against sharing the account's `workers.dev` subdomain with untrusted Workers, and explains moving to a custom domain. A self-hoster with no GitHub App secrets gets mode 1 only: `/api/config` reports the App as unavailable, and the app must keep working when `/api` is down or rate-limited.
- **Logging:** invocation logs are off for `/api/auth/*`, and other logs exclude paths, query strings, bodies, GraphQL variables and tokens. Errors return generic messages with a request ID.

### 8.2 The GitHub gateway
The app never holds a GitHub token in either mode. It calls a **gateway** that offers a fixed set of named operations, such as:
- `getPullRequest`, `listThreads`, `getFile`, `renderMarkdown`
- `addDraftThread`, `replyToThread`, `updateDraft`, `deleteDraft`
- `submitReview`, `discardReview`, `resolveThread`
- `commitFiles`, `searchMentionable`

Two implementations share one operation catalog and one set of rules:
- **Mode 2:** the app Worker's `/api/gh` proxy.
- **Mode 1:** the vault (8.3).

**Rules both enforce:**
- **Persisted operations.** The gateway holds the exact GraphQL query text for each operation. The client sends only the operation name and variables, which are checked against a schema. No query text from the client, no batching, no aliases beyond what the stored queries use.
- **Bound to one PR.** Every operation names a PR (owner, repo, number). The gateway reads the PR itself and derives the head repository and branch from GitHub, never from the client.
  - Reads are limited to that PR's repositories.
  - `commitFiles` must target that PR's head branch, carry `expectedHeadOid`, and touch only the paths allowed in 7.7.
  - Thread operations must name threads that belong to that PR.
- **Writes are spaced and capped.** All mutations run one at a time, about a second apart, honoring `retry-after`, with a per-session cap on writes per minute. This is enforced in the gateway, not only in the app.
- **REST calls** must match a method and path template with declared query parameters only (`callback` is always rejected) and a fixed `Accept` header per operation. The upstream host is always `https://api.github.com`, and redirects are never followed.
- **Responses** have their headers rebuilt rather than copied: `Content-Type: application/json`, `Content-Disposition: attachment`, a sandboxing CSP, `Cross-Origin-Resource-Policy: same-origin`, `nosniff`, `Cache-Control: no-store`. Upstream bodies are streamed, not parsed (the 10 ms CPU limit).

### 8.3 The key vault (mode 1)
- A small, separately audited site on its own origin and deployment (8.1). It runs no third-party code beyond what it needs for crypto and WebAuthn, and has its own strict CSP.
- **Two faces:**
  - **The gateway frame:** a hidden iframe the app embeds. It performs gateway operations and has no UI.
  - **The keys UI:** a small window or visible panel on the vault origin, used to paste tokens, set up and use the passkey, unlock, see which identity is used per owner, and remove keys.
  - The two talk to each other over `BroadcastChannel`.
- The app has no operation that reads, sets, replaces or exports a key; it can only ask the vault to open the keys UI.
- **Framing and messaging:**
  - The vault's CSP `frame-ancestors` is the exact app origin.
  - The gateway frame refuses to run when it is not framed.
  - It accepts its message port only once per load, and only when `event.origin` is the app origin and `event.source` is its parent.
  - The app accepts the vault's port only when `event.origin` is the vault origin and `event.source` is the vault iframe's window.
  - The app ignores window messages from Mermaid frames entirely.
- **Encryption at rest:**
  - Each token is encrypted with AES-GCM under a data key.
  - The data key is wrapped by a key derived from a passkey through the WebAuthn PRF extension, unlocked once per session with Windows Hello, Touch ID or a security key.
  - Where PRF is unavailable, the wrapping key comes from a passphrase (PBKDF2-SHA256, 600,000 iterations, 16-byte salt).
  - "This session only" keeps tokens in memory.
  - The UI claims protection against a stolen laptop or copied profile only for these modes, which is all of them.

### 8.4 What is stored where

| Data | Where | Protection |
|---|---|---|
| Your-own-key tokens | Vault-origin IndexedDB | AES-GCM data key wrapped by a passkey (PRF) or passphrase; or memory-only |
| GitHub App access token | `__Host-rmd_s` cookie: HttpOnly, Secure, SameSite=Strict, Path=/, about 8 h | AES-256-GCM sealed under an HKDF-derived key from a Worker secret; additional data = cookie name, purpose, version, key ID; payload holds user ID and session ID |
| GitHub App refresh token | `__Host-rmd_r` cookie: same flags; read only by the refresh and sign-out endpoints | Same sealing; payload holds the same user and session IDs, which must match the access cookie; absolute session cap of 30 days inside the payload |
| OAuth state + PKCE verifier | `__Host-rmd_oauth`: SameSite=Lax, 10 min | Sealed |
| Review drafts | GitHub (the pending review) | GitHub |
| Unsaved document edits | App-origin IndexedDB, keyed by GitHub user ID, PR, file and base head commit | Not described as encrypted. Cleared on sign-out, on account change and after 14 days |
| Preferences, recent PRs | App-origin localStorage, keyed by user | Recent PRs cleared on sign-out |
| Comment text being written and the review summary | App-origin sessionStorage (this tab only), `rmd:kept:<user>\|<PR>\|<slot>` | Text only (no login, token or GitHub response); dropped when sent or cancelled, cleared on sign-out |
| Anything on the server | Nothing | — |

Requests carrying duplicate cookie names are rejected.

### 8.5 Review-MD metadata in GitHub comments
Review-MD adds a hidden HTML comment to the comments it creates. There are two kinds:
- `<!-- reviewmd:anchor v1 <base64url JSON> -->` on ordinary comments. The JSON holds `path`, `line`, `blobSha` and `quote` (the exact selected text, plus a few characters of context on each side).
- `<!-- reviewmd:proposal v1 <base64url JSON> -->` on file-level proposals. The JSON holds `path`, `startLine`, `endLine`, `blobSha`, `original` (the exact original lines) and `replacement`.
  - The visible part of a proposal comment is a short intro plus a ```` ```diff ```` block generated from `original` and `replacement`, so it reads well on github.com and in email.

**Reading rules (metadata is untrusted input):**
- Metadata is read only from the first comment of a thread. It is attributed to that comment's real GitHub author, with their association to the repo shown.
- `path` must equal the thread's path, or the metadata is ignored.
- For proposals, Review-MD regenerates the expected diff block from the metadata. If it does not match the visible block byte-for-byte, the proposal is marked **inconsistent** and cannot be accepted.
- If a comment was edited by someone other than its author, the card says "edited by X".
- **Re-anchoring:** a proposal applies only where `original` still matches exactly at `startLine`; otherwise it is outdated. An anchor highlights its `quote` if found on its line, or the nearest exact match within a few lines; otherwise it falls back to the line.
- Parsing is strict, with size caps. Proposals that would exceed GitHub's comment limit are refused with a message.

### 8.6 Editor internals
- **Library:** Milkdown kit with presets commonmark and gfm, plus the history, listener, upload and clipboard plugins.
  - Pin the first release that contains upstream PRs #2557, #2558 and #2560, and never anything below 7.21.3.
  - Do not use plugin-emoji or the components link tooltips; both had script-injection bugs.
  - Add custom nodes for front matter, raw HTML blocks, alerts and Mermaid.
  - Put a URL allow-list (http, https, mailto, relative, `#`, Review-MD-created raster `blob:`) on every link and image attribute.
- **Splice saving module** (Review-MD-owned, a pure function, fuzz-tested):
  - **Load:**
    1. Fetch the exact bytes at the head commit.
    2. Record the byte-order mark, line endings and trailing text.
    3. Parse to a syntax tree with positions.
    4. Map each top-level block, and the children of lists, block quotes and tables, to its source range.
    5. Record each block's own Markdown style (list markers, fences, emphasis characters and so on).
  - **Save:**
    - Unchanged blocks are copied byte-for-byte, and original gaps between blocks are kept.
    - Changed lists and tables are spliced at item or row level.
    - Changed paragraphs keep their original source lines wherever those lines did not change (line-preserving merge), which matters for hard-wrapped text.
    - Other changed blocks are re-serialized in that block's own recorded style.
    - Line endings are restored.
  - **Verify:** re-parse the result and confirm it matches the editor. If it does not, widen the rewritten region. If it still fails, fall back to full serialization, which the commit dialog flags as a large diff, offering to cancel and make the edit in Source view instead.
  - **Coarse mode:** a file that cannot be mapped block-for-block opens with comments working but WYSIWYG saving disabled, pointing to Source view.
  - **Acceptance criterion (spike S9 and CI):** on a corpus of real LLM-written documents, a single-word edit changes only the edited source lines in hard-wrapped paragraphs and only the edited block otherwise, in at least 99% of cases, with no case where text the user did not touch changes meaning.
- **Line mapping:** source line to editor position and back, for anchoring threads and for the "line not in this PR" warning. Inside a paragraph, mapping uses the anchor quote where available, otherwise an approximation. Lists, tables and code blocks map exactly.
- **Source view:** CodeMirror 6 with its line separator set to the file's line ending. Files with mixed line endings open read-only in Source view to avoid drifting from GitHub's line numbers.
- **Renderers build DOM nodes or editor decorations, never HTML strings.** This covers code highlighting, alerts, footnotes, the word-level proposal diff and the commit-dialog diff.
- **Rendering fidelity in v1:**
  - **Rendered as GitHub does:** GFM tables, task lists, strikethrough, autolinks, footnotes, alerts (`> [!NOTE]`), Mermaid and code highlighting.
  - **Shown as source chips and preserved byte-for-byte:** math, raw HTML and front matter.
  - **Left as typed:** emoji shortcodes.

## 9. Security requirements

The owner asked for security to be triple-checked. Script injection is the one attack that defeats both modes, so the design rests on three rules:
1. Untrusted content never runs in an origin that holds a token.
2. Even a compromised page can only do narrow, PR-bound things.
3. Anything with a long advisory history runs in an opaque-origin sandbox.

### 9.1 Required before the hosted copy goes public
1. **No tokens in the app origin.** The vault is a separate deployment (8.1, 8.3). Key entry and unlock happen only in vault-origin UI. Mode-2 tokens live only in sealed HttpOnly cookies.
2. **The gateway rules in 8.2,** in both the vault and the Worker: persisted operations, PR binding, path rules, write spacing and caps.
3. **Rendering choke points:**
   - Document text reaches the page only through the Milkdown/ProseMirror schema, with URL validators on every link and image attribute.
   - Raw HTML blocks and GitHub comment HTML go through DOMPurify 3.4.17 or later, configured once at startup: HTML profile; `style`, `class` and `id` attributes and form elements forbidden; no in-place mode; no allow-list-changing hooks.
   - PR titles, paths, branch names, logins and metadata are written only as text, never as HTML.
4. **Paste:** prosemirror-view 1.42.3 or later, with schema validators applied to pasted content.
5. **Mermaid sandbox:**
   - Mermaid runs only in `/sandbox/mermaid.html`. That page's own response headers make it a sandboxed, opaque-origin document however it is loaded: `Content-Security-Policy: sandbox allow-scripts; default-src 'none'`, scripts only from the sandbox path, no network, `frame-ancestors` set to the app origin. It refuses to run when not framed.
   - It is embedded with `sandbox="allow-scripts"` only, one frame per diagram (7.13), and runs Mermaid 11.16.1 or later at `securityLevel: 'strict'`.
   - The message port is transferred once, on the first load of a freshly created frame; a frame that loads twice is removed. Messages are schema-checked and size-capped. A watchdog removes frames that stop responding.
   - SVG is never inserted into the app's DOM.
6. **App CSP** (in `_headers`, under 2,000 characters):
   - `default-src 'none'`
   - `script-src` restricted to the app's `/assets/` path
   - `style-src 'self'`
   - `img-src 'self' blob: data:` plus GitHub's image hosts (camo, avatars, raw, user-images)
   - `connect-src 'self' https://api.github.com`
   - `frame-src 'self'` plus the vault origin
   - `base-uri 'none'`, `object-src 'none'`, `form-action 'self'`, `frame-ancestors 'none'`
   - Trusted Types with only the named policies `reviewmd-worker`, `reviewmd-inert`, `dompurify` and `ProseMirrorClipboard`: report-only during development, **enforced before public launch**
   - Plus `Referrer-Policy: no-referrer`, `nosniff`, `Cross-Origin-Opener-Policy: same-origin`, HSTS and a minimal `Permissions-Policy`. `Cross-Origin-Resource-Policy: same-origin` is set everywhere except the sandbox path.
   - A deploy check confirms the CSP is served on deep links.
7. **Every `/api` request, reads included,** requires an exact `Origin` match, `Sec-Fetch-Site: same-origin` when the header is present, a custom `X-ReviewMD` header and, for writes, a JSON content type. No CORS headers are ever sent. Every Worker response sets its own security headers.
8. **OAuth (mode 2):**
   - GitHub App web flow with state of at least 128 bits, compared in constant time, and PKCE S256.
   - An exact redirect URI under `/api/auth/callback`, and `returnTo` validated as a same-origin app route.
   - "Request user authorization during installation" is off: after installing, users go through the normal sign-in, and the setup URL's `installation_id` is ignored.
   - Token responses without an expiry and a refresh token are rejected, so a misconfigured self-hosted app fails loudly.
   - **Refresh** happens only at `POST /api/auth/refresh`. The client makes it single-flight with Web Locks (shared lock for calls, exclusive lock for refresh), refreshes ahead of expiry, and retries once.
   - If GitHub reports a refresh token as already used, the server answers 409. The client tells the user the session may have been stolen and links to their GitHub authorizations page.
   - **Sign-out** redeems the refresh token once (which kills the old access token and any copied refresh cookie), revokes the newly issued access token, and discards the result. **Sign out everywhere** deletes the grant.
9. **Cookies** as in 8.4: `__Host-` for all of them, sealed with additional data bound to the cookie name, matching user and session IDs, duplicate names rejected.
10. **GitHub App permissions:**
    - Contents read/write, Pull requests read/write, Metadata read.
    - No organization permissions (so repo admins can install it themselves), no Workflows, no webhooks.
    - The hosted App is public, so any account can install it.
11. **Approve integrity** as in 7.9: reviews are pinned to the viewed head commit, blocked if the head moved, and require an acknowledgement when the PR has files Review-MD did not show.
12. **Proposal integrity** as in 7.6 and 8.5.
13. **Images** as in 7.12: paths clamped, fetched by content hash, raster formats only by byte sniffing, SVG only through the sanitizer as a `data:` image, count caps, and no Worker image proxy.
14. **Supply chain:**
    - The lockfile is committed, installs use `npm ci`, and install scripts are off unless allow-listed.
    - DOMPurify, Mermaid, prosemirror-\* and Milkdown are pinned exactly.
    - Dependabot uses a 7-day cooldown for version updates; security updates are taken immediately.
    - Actions are pinned by commit SHA, with a read-only `GITHUB_TOKEN` by default.
    - The Cloudflare deploy token is scoped to these Workers.
    - `CODEOWNERS` covers the renderer, CSP, auth, gateway and vault code.
15. **A CI script-injection test corpus,** run against the real renderers under the production CSP. It includes DOMPurify's test vectors, the proof-of-concept inputs from every Mermaid advisory, ProseMirror paste cases, `javascript:`, `data:` and SVG URLs, DOM-clobbering inputs, and code-fence languages aimed at the highlighter.
16. **An independent adversarial security review** of auth, the gateway, the vault, the sandbox and the renderers, done by fresh-context reviewers that did not write the code, before the hosted copy is announced. Its findings are fixed or written into `SECURITY.md` as accepted risks. A human security review is recommended before wide promotion.

### 9.2 Also required in v1
- **DoS limits:** a document size cap; Markdown parsing in a Web Worker with a timeout; the Mermaid watchdog; the image and diagram caps.
- **Quota protection:** the WAF rate-limiting rule (hosted copy), in-Worker per-IP limits on `/api/auth/*` and per-user limits on the proxy (approximate dampers only), the shared poller with idle back-off, and the usage alert.
- **`SECURITY.md`** covers:
  - "The server never sees your key" holds only while the served code is honest.
  - Self-hosters inherit responsibility for their Cloudflare account and deploy pipeline.
  - The accepted risks (9.3).
  - How to report vulnerabilities.

### 9.3 Accepted residual risks
- **In-page commit and approve confirmation (owner's choice).** If a script-injection bug ever ran code in the app origin, that code could commit to the open PR's Markdown files, or approve or request changes on that PR, without the dialog. The gateway rules limit it to the PR being viewed, its Markdown files, its head branch, and capped write rates, and approvals are pinned to the viewed head. It cannot steal a mode-1 key, but in mode 2 it can act as the user while the page is open. A confirmation window on the vault origin would close this; it is the first hardening step if the risk assessment changes.
- **Hosted-code trust.** Users of the hosted copy trust the JavaScript it serves. Only self-hosting removes that.
- **Stateless sessions.** A stolen mode-2 session cookie works until it expires or the user signs out.

## 10. Spikes before feature work

The owner will provide a test GitHub org and one machine account; GitHub allows one per person for automation. Across different test repos, the machine account plays the outside collaborator, the public non-member and the fork owner. Tokens for these accounts are stored as GitHub Actions secrets for a contract-test workflow that runs by hand, weekly, and on pushes and pull requests to `main` (with a setting missing it fails a hand-started or scheduled run, and only warns on a push or pull request).

| # | Question | What it decides |
|---|---|---|
| S1 | Does a reply while a review is pending join the review, or post now? | Reply UX and copy |
| S2 | Which commit do new draft threads anchor to after the head moves? | Whether Review-MD must submit or recreate the pending review after its own commits |
| S3 | Do `resolveReviewThread`, `addPullRequestReviewThread`, `createCommitOnBranch` and `assignableUsers` work with fine-grained tokens and GitHub App user tokens, and with which permissions? | Permission recipes, @mention source |
| S4 | Can a fine-grained token read another owner's public PR threads through GraphQL? | Whether mode 1 needs REST fallbacks there |
| S5 | Can user tokens commit to a fork's PR branch with "allow edits from maintainers"? | Fork PR editing |
| S6 | Does a longer ```` ````suggestion ```` fence render as an applicable suggestion? | Suggestions in docs containing code blocks |
| S7 | What is `createCommitOnBranch`'s practical size limit? | Image size cap (no Git Data API fallback) |
| S8 | Do sandboxed Mermaid frames work as a static asset with the specified CSP, and do they run in a separate process? | Sandbox hosting, DoS behavior |
| S9 | Milkdown splice saving on a corpus of real LLM-written docs, against the 8.6 acceptance criterion | Use upstream preservation directly, wrap it, or own it |
| S10 | Which browsers and platforms support WebAuthn PRF for passkey unlock (Windows Hello, Chrome, Edge, Safari, Firefox, security keys)? | How often users fall back to a passphrase |

Test matrix for S3 to S5: token type (fine-grained, GitHub App user, classic) × repo relationship (own repo, org member, outside collaborator, public non-member, fork with maintainer edits).

## 11. Testing
- **Unit:**
  - the splice module, with fuzz and round-trip tests over the document corpus, including CRLF, BOM, tabs and hard-wrapped paragraphs;
  - line mapping, diff-hunk parsing, suggestion fences, anchor and proposal metadata (including the inconsistent and forged cases);
  - cookie sealing, gateway rules (PR binding, path rules, persisted operations, query-parameter and JSONP rejection), and vault message checks.
- **Contract:** the spike suite against the test org, run by hand, weekly, on pushes and pull requests to `main`, and before releases. The mock GitHub the browser tests use refuses what GitHub refuses (a line comment off the diff, approving or requesting changes on your own pull request, requesting changes with no summary); the contract run confirms its wording.
- **Browser (Playwright):** against a mocked GitHub:
  - sign-in in both modes, including passkey or passphrase unlock;
  - opening a PR, commenting inside and outside hunks, @mention autocomplete;
  - proposing, accepting and committing through the dialog;
  - submitting a review, including the head-moved and unreviewed-files paths;
  - resolving, showing and hiding resolved threads, theme, and margin alignment on scroll in all three views.
- **Security:** the CI injection corpus under the production CSP. Deploy checks for the CSP on deep links and for 404s on the vault host.

## 12. Milestones (my call)
1. **M0, foundations:** repo, two-Worker scaffold, CI and the supply-chain settings, the spikes (S1 to S10), and the splice module against the corpus.
2. **M1, review tool:** both sign-in modes with the vault; opening PRs, file switching, rendered and source views (read-only); the comment margin, earmarks, anchors, replies, resolve, show/hide resolved; @mentions; drafts and Submit review with the Approve safeguards; Mermaid viewing; theme. This is useful on its own.
3. **M2, editing:** WYSIWYG editing with splice saving, the out-of-PR warning, Propose change (suggestions and file-level proposals), Accept, Commit with the dialog, image paste, Mermaid editing, split view.
4. **M3, launch:** Trusted Types enforced, the full injection corpus green, the adversarial security review with its fixes, `SECURITY.md`, README with the Deploy button and self-hosting guide, the hosted copy on the owner's domain.

## 13. Left to the builder
- Component structure, styling, icons and keyboard shortcuts.
- Exact library versions, within the pinning rules.
- Whether the vault's keys UI is a small window or a visible panel, as long as it is on the vault origin.
- Polling intervals and back-off tuning within 7.15.
- Whether to use Milkdown's upstream block preservation directly or wrap it, decided by spike S9.
- Exact copy for warnings and errors, in plain language.

## 14. Calls made without the owner (please check)
1. **A key vault on its own origin and deployment** for "your own key", with key entry and unlock only in vault UI (8.3).
2. **Gateway rules** that bind every action to the open PR, its Markdown files and its head branch (8.2). This also means Review-MD will not commit to files outside the PR or under `.github/workflows/`.
3. **Approve safeguards:** blocked when the PR moved since you looked, and an acknowledgement when the PR has files Review-MD did not show (7.9).
4. **Classic tokens** only behind an "advanced" warning, kept for the session only by default.
5. **Milkdown** as the editor library.
6. **Split view's rendered side is a preview,** not a second editor.
7. **Comments Review-MD creates carry a hidden anchor** to the exact text you selected. Comments outside the PR's changed lines become file-level comments with a visible quote, which Review-MD still places beside the text (7.8, 8.5).
8. **Proposal handling:**
   - Proposals outside the diff use a file-level comment with a diff block and hidden metadata.
   - Accepting stages a proposal as an edit, so several can go into one commit.
   - Proposals that were edited, are inconsistent, or come from non-associated users are flagged or collapsed (7.6).
9. **Images:**
   - Pasting images is only for people who can commit, and is off for Git LFS repos.
   - No images in comments in v1.
   - External images go through GitHub's image proxy.
   - At most 200 images and 50 diagrams per document.
10. **Batching:** drafts are stored on GitHub as your pending review, not in the browser. Resolve and commits act immediately and are not batched.
11. **Read-only states:** merged and closed PRs are read-only for edits, with comments still allowed. Files with mixed line endings are read-only in Source view.
12. **WYSIWYG limits:** math, raw HTML and front matter show as preserved source chips; emoji shortcodes are not rendered.
13. **Scope:** no phone layout, no live co-editing, github.com only, no MDX.
14. **Local data:** unsaved edits and recent PRs are kept locally per user (unsaved edits for 14 days) and cleared on sign-out.
15. **The hosted GitHub App is public,** so any account can install it.
16. **The pre-launch security review** is done by independent fresh-context AI reviewers, with a human review recommended before wide promotion.
17. **Milestones** as in section 12: a useful review-only release (M1) comes before editing (M2).
18. **License: MIT.**
