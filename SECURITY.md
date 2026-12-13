# Security

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Only the maintainer sees the report. Include what you found, the steps to reproduce it, and what you think an attacker could do with it. You will get a reply as soon as the maintainer can look at it.

## What Review-MD promises, and what it does not

**The server never sees your key.** Your own GitHub key is entered and kept in the vault, a separate site on its own address. The app's server does not receive it. This promise holds only while the code that is served to you is honest. A hosted copy runs JavaScript that its owner publishes, so you are trusting that the code you receive is the code in this repository.

**Self-hosting moves the trust to you.** If you run your own copy, you own your Cloudflare account, your GitHub App and your deploy pipeline. Anyone who can change those can change what your users run. Keep your deploy token limited to your own Workers, and keep the account's `workers.dev` subdomain away from untrusted Workers.

**Browser security reports are counted and dropped.** `POST /api/csp-report` is the one exception to the API request checks because browsers send these reports without the app's custom header or JSON media type. The Worker cancels the report body without reading it, makes no changes to application state, and acknowledges it with an empty response. The usual request log counts it by route kind and status.

## How the vault keeps your own key

- **Saved keys are stored encrypted.** With a passkey or a passphrase, each key is encrypted before it is saved in the vault's browser storage. The key that decrypts them (the working key) is never written anywhere: not to IndexedDB, not to localStorage, not to sessionStorage. It is held in the memory of the open vault pages (the hidden frame in each Review-MD tab, and the Keys window) and passed between them over a channel only the vault's own pages can use.
- **Unlocking lasts up to 8 hours, and only while Review-MD is open.** The keys lock when the 8 hours end, when you choose **Lock**, when you sign out, and when the last Review-MD tab and Keys window close. **Reloading your only Review-MD tab also locks them** (with no Keys window open, the reload closes the last page that held the working key), and you unlock again. **Lock** and **Sign out** lock every open tab at once.
- **Keys that are never saved follow the same rule.** An older-style key, and every key in "this session only" mode, is held only in that same memory, is forgotten at the same moments, and is never written to storage.
- **Signing out locks; erasing is a separate, confirmed step.** Signing out of "Your own key" locks the keys and opens the Keys window, which asks whether to erase the saved keys as well. Nothing is erased without a yes. Erasing the keys also signs Review-MD out in every tab and clears the recent pull requests and settings it kept for that mode.
- **The Keys page is never shown inside another page.** Its headers forbid framing by any site, and it refuses to start if it finds itself in a frame. Only the vault's hidden page (`gateway.html`) may be framed, and only by the app.
- **Changes to GitHub are paced inside the vault.** The vault starts at most one change per second and 20 per minute, counted across every open Review-MD tab, and after GitHub answers "slow down" it sends no change until the time GitHub named has passed. To share the count between tabs, the vault keeps the start times of recent changes (times only, nothing else) in its own localStorage.

## Accepted risks

These are known limits that the project has chosen to accept for now.

- **Commits and approvals are not confirmed in a separate window.** If a bug ever let untrusted code run inside the Review-MD page, that code could commit to the Markdown files of the pull request you are viewing, or approve or request changes on it, without a confirmation dialog. Review-MD limits this: the code can only reach the pull request on screen, its Markdown files and its head branch, and writes are rate-limited. Approvals are tied to the commit you viewed. In your own-key mode it cannot take your key, but while the page is open it can act as you. A confirmation window on the vault site would close this gap, and it is the first change to make if this risk is judged too high.
- **Hosted code is trusted.** People using the hosted copy trust the JavaScript it serves. What limits it: the code is public in this repository, and the page runs under a strict security policy. Running your own copy removes that trust; nothing short of that does.
- **Sessions are not revocable one by one.** The GitHub mode keeps no session list on the server, so stolen sign-in cookies keep working until they run out or Review-MD's access is removed on GitHub. The GitHub token inside the sign-in cookie lasts 8 hours, but the renewal cookie beside it lasts up to 30 days and gets new tokens on its own. What limits it: both cookies are locked to the site. Removing access when you sign out is best effort. **Sign out** and **Sign out everywhere** ask GitHub to revoke Review-MD's token or its whole authorization, but if GitHub is slow or down, or someone who copied your cookies has already renewed them (which uses up your copy), there may be nothing left that Review-MD can revoke with. **Sign out everywhere** tells you when GitHub did not confirm the removal. The sure way to end a session on another device is to revoke Review-MD in GitHub's settings, at <https://github.com/settings/apps/authorizations>; the notice shown when a session may have been taken over links there. A server-side session list would close this gap, at the cost of storing state.
- **The server does not space out changes in "Sign in with GitHub" mode.** GitHub asks for at least one second between changes. In that mode the page itself waits a second between them, and the server caps each sign-in at 20 changes a minute, but the server keeps no state between requests, so it cannot enforce the one-second gap against a page that has been tampered with. ("Your own key" mode enforces the gap inside the vault, as described above.) What limits it: the per-minute cap, and GitHub's own limits behind it.
- **An unlocked vault can be used by the app page while it stays open.** Sharing the working key between the vault's pages means any open vault page of this browser profile can use the saved keys until they lock. This does not let the app page read a key, and it ends at lock, sign-out, the 8-hour limit, or when the last Review-MD page closes.
