# Security

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Only the maintainer sees the report. Include what you found, the steps to reproduce it, and what you think an attacker could do with it. You will get a reply as soon as the maintainer can look at it.

## What Review-MD promises, and what it does not

**The server never sees your key.** Your own GitHub key is entered and kept in the vault, a separate site on its own address. The app's server does not receive it. This promise holds only while the code that is served to you is honest. A hosted copy runs JavaScript that its owner publishes, so you are trusting that the code you receive is the code in this repository.

**Self-hosting moves the trust to you.** If you run your own copy, you own your Cloudflare account, your GitHub App and your deploy pipeline. Anyone who can change those can change what your users run. Keep your deploy token limited to your own Workers, and keep the account's `workers.dev` subdomain away from untrusted Workers.

**Browser security reports are counted and dropped.** `POST /api/csp-report` is the one exception to the API request checks because browsers send these reports without the app's custom header or JSON media type. The Worker cancels the report body without reading it, makes no changes to application state, and acknowledges it with an empty response. The usual request log counts it by route kind and status.

## Accepted risks

These are known limits that the project has chosen to accept for now.

- **Commits and approvals are not confirmed in a separate window.** If a bug ever let untrusted code run inside the Review-MD page, that code could commit to the Markdown files of the pull request you are viewing, or approve or request changes on it, without a confirmation dialog. Review-MD limits this: the code can only reach the pull request on screen, its Markdown files and its head branch, and writes are rate-limited. Approvals are tied to the commit you viewed. In your own-key mode it cannot take your key, but while the page is open it can act as you. A confirmation window on the vault site would close this gap, and it is the first change to make if this risk is judged too high.
- **Hosted code is trusted.** People using the hosted copy trust the JavaScript it serves. What limits it: the code is public in this repository, and the page runs under a strict security policy. Running your own copy removes that trust; nothing short of that does.
- **Sessions are not revocable one by one.** The GitHub mode keeps no session list on the server, so stolen sign-in cookies keep working until they run out or Review-MD's access is removed on GitHub. The GitHub token inside the sign-in cookie lasts 8 hours, but the renewal cookie beside it lasts up to 30 days and gets new tokens on its own. What limits it: both cookies are locked to the site. Removing access when you sign out is best effort. **Sign out** and **Sign out everywhere** ask GitHub to revoke Review-MD's token or its whole authorization, but if GitHub is slow or down, or someone who copied your cookies has already renewed them (which uses up your copy), there may be nothing left that Review-MD can revoke with. **Sign out everywhere** tells you when GitHub did not confirm the removal. The sure way to end a session on another device is to revoke Review-MD in GitHub's settings, at <https://github.com/settings/apps/authorizations>; the notice shown when a session may have been taken over links there. A server-side session list would close this gap, at the cost of storing state.
