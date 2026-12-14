# Review-MD

Review the Markdown in a GitHub pull request as a rendered document, with comments in the margin.

One repo, two Cloudflare Workers: the app (the page plus `/api/*`) and the vault (a separate site on its own address that holds your key).

The copy the project owner hosts is for the owner's own testing until launch (milestone M3 in the design spec, when the page's Trusted Types policy is enforced rather than only reported). To use Review-MD before then, run it on your computer or host your own copy (below).

## Run it on your computer

You need Node 24 or newer.

```bash
npm ci
cp .dev.vars.example .dev.vars   # fill in only if you want "Sign in with GitHub"
# or let the script create the GitHub App and fill .dev.vars for you (opens your browser):
node scripts/setup-github-app.mjs --dev --url http://localhost:5173
npm run dev                      # the app, at http://localhost:5173
npm run dev:vault                # the vault, at http://localhost:5174 (second terminal)
```

Start the vault too if you want to try "Your own key": the sign-in page opens the key window at the vault's address, and the app is built to know that address (see below). "Sign in with GitHub" only shows up when `.dev.vars` is filled in.

The Markdown test documents in `test/corpus/markdown/` are deliberately stored with their original line endings (CRLF, CR-only, a byte-order mark); `.gitattributes` keeps git from rewriting them, so leave their bytes alone when editing.

Other commands: `npm test`, `npm run typecheck`, `npm run lint`, `npm run build`. Some of `npm test`'s checks look at the built app, so run `npm run build` first: without `dist/` those checks are skipped on your machine and fail in CI (which builds before testing). `npm run test:contract` runs live checks against a GitHub test org and does nothing unless you set it up; see `contract/README.md`.

Dev, production and browser-test builds first bundle Mermaid into the script for `/sandbox/mermaid`. The sandbox draws the SVG in its own document. The app bundles never load Mermaid.

Mermaid diagrams draw only in sandboxed frames with no access to the page. A document draws at most 50 diagrams; the 51st shows its source with a "Draw this diagram" button. Diagrams draw lazily as they scroll into view, four at a time, and a diagram that has not finished after 10 seconds is dropped and shown as its source. Diagrams follow the light or dark theme: when the theme changes, each diagram is drawn again in the new one (those near the view at once, the others as they come near), and redraws do not count against the 50.

`test/e2e/mermaid.spec.ts` draws every input in `test/corpus/xss/` (proof-of-concept inputs from published Mermaid advisories) in one document and checks that the page around the diagrams is unchanged. Its two S8 probes need the installed Google Chrome, because Playwright's own full Chromium cannot start on every machine. They are skipped by default; run them with `RMD_S8=1 npx playwright test test/e2e/mermaid.spec.ts --project chrome-s8` (in PowerShell, set `$env:RMD_S8='1'` first).

Without `REVIEWMD_APP_ORIGIN` and `REVIEWMD_VAULT_ORIGIN` set, builds and dev servers use the local addresses above. Both addresses are baked into the app at build time (the app needs the vault's, the vault needs the app's), so set them the same way for `npm run dev`, `npm run build` and `npm run deploy`. `npm run test:e2e` starts both on their own ports (5273 and 5274) and sets them for you. It also starts a fake GitHub (`test/mock-github`, port 5199) that the test Worker talks to, and writes `.dev.vars.e2e` with fake App values and a fresh random `SESSION_KEY` each run, so no real GitHub account, key or secret is involved (the file is git-ignored; the fake GitHub is test-only and is never part of a build; after `npm run build`, `npm test` fails if `dist/` mentions it). The Worker only sends tokens to `https://` GitHub addresses; plain `http://localhost` is accepted only when the app itself runs on localhost. `npm run deploy` refuses to run unless both are set to real `https://` addresses (not `localhost`).

Opening a Markdown file from a pull request shows it as a read-only document (Rendered) or as plain text (Source). The file is first parsed in a background Worker, with a 1 MiB size cap and a time limit of 2 seconds plus 2 milliseconds per KiB of the file, and the page draws the document that Worker built; it never parses Markdown itself. A file over 1 MiB is not shown here and links to GitHub. A file that takes too long to parse, whose drawing would take more than 50,000 page elements, that nests more than 80 levels deep in the page, or that carries more than 4 MiB of link, title and other attribute text gets a short notice instead of the document; the notice offers "Show the source", which opens the file as plain text (only the lines on screen are drawn, so a large changelog stays readable), a link to GitHub and, when the parse ran out of time, "Try again". In practice the 50,000-element limit is reached at about 2,600 rows of a six-column table, or about 4,500 list items with formatting in them (thousands of short lists between paragraphs still fit); a file over it says it is too long to show here, and can still be read as plain text. Tables and footnotes are drawn as GitHub draws them: table cells beyond the header's width and footnote definitions nothing refers to are left out of the Rendered view (they are still in Source), and of several footnote definitions with the same label only the one GitHub keeps is drawn. Raw HTML, math and front matter are shown as labelled boxes and kept as written; a raw HTML preview draws only the elements and attributes GitHub draws for the same file, and a preview that would lose any of the block's text (down to one space or line break), or a title or image description GitHub keeps, is not shown at all. A preview also goes no more than 80 levels of layout deep, where a `ruby` counts as five and a `details` as two, because the browser builds that many for each. The Source view colours Markdown syntax only when the Worker has checked the same text in time; it is plain text for a file with a very long paragraph (a run of text up to 8,000 characters is always coloured, and one up to 32,000 if it has little inline syntax: about 188 rows of a six-column table with a link and a code span in each row, or about 326 rows of plain cells; fenced code, HTML blocks and numbered lists do not count as runs), with deeply nested lists followed by many lines, or with more than 50,000 syntax tokens in any 250 consecutive lines (the densest window it admits draws in about a third of a second). Switching between Rendered and Source keeps both views laid out, so coming back to one costs no new layout (in a browser without `content-visibility` the view that is not shown is simply hidden, and laid out again when it comes back). A raw HTML block's own source sits behind a closed "Show the HTML" control and is drawn only when opened (its first 20,000 characters; the rest is in Source). `src/doc/` must never build HTML from strings: ESLint refuses `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `DOMParser` and `dangerouslySetInnerHTML` there. The one exception is inside the sanitizer (`src/doc/sanitize.ts`): to check that a preview lost no text it parses the block a second time with `DOMParser`, into a document that is never drawn, runs nothing and loads nothing, and reads only its text, titles and image descriptions. That parse and its `reviewmd-inert` Trusted Types policy live in `src/doc/trusted.ts`, which hands back only the parsed document; ESLint refuses `createPolicy` and `createHTML` anywhere else under `src/`.

Markdown images and images in raw HTML previews load as they approach the viewport, with up to four image-related GitHub API calls in flight per document. Repository images come from the pull request's head commit through the GitHub API. Review-MD makes local blob URLs for recognized PNG, JPEG, GIF, and WebP files, and data URLs for SVGs after removing scripts and event handlers. External images load through GitHub's Camo proxy when GitHub supplies a proxy URL. An image that cannot be shown gets a placeholder, with a link that opens the GitHub file or original external address in a new tab when that address is usable.

The 200-image limit is shared by Markdown and HTML previews, including each picture variant. Repository images are capped at 10 MiB per file and rasters at 33,554,432 pixels. Repository SVGs are capped at 262,144 UTF-16 code units and 256 attributes per tag, with a 1,000 ms sanitizing budget per document. The final admitted SVG can overrun that budget by the time it takes to sanitize one SVG at the cap. That took about 176 ms in Chromium, within the 500 ms margin to the 1,500 ms limit.

Security note (an accepted limit): the browser's own layout of very long text can still keep a tab busy for seconds, for example one paragraph or one code line of tens of thousands of characters that switch between left-to-right and right-to-left writing, one very long unbroken word in a script such as Arabic or Thai, or a raw HTML table whose cells each span hundreds of columns. GitHub's own page pays the same cost for the same file, so Review-MD does not refuse such files; it lays each document out once, as GitHub does, and never draws text GitHub would not draw (hidden table cells, unreferenced footnotes, a raw HTML block's source). In Chromium, opening a second file that also holds a single line of hundreds of kilobytes (measured: a 780 KB line of Chinese, Japanese or Korean text right after a 400 KB one) can keep the tab busy for about a minute, because the browser reuses text-shaping work from the first file; opening the second file in a new tab avoids it. `hostile-input.spec.ts` records these cases without holding them to its time limit. A second accepted limit: some Markdown still costs the parser more than its size suggests: tens of thousands of unclosed `[](` in one paragraph, or one paragraph (of roughly 50 to 230 KB) holding thousands of emphasis or strikethrough pairs or of stray `]`. That work happens in the background Worker and never blocks the page; when it runs past the time limit the file gets the notice above, with "Try again" and "Show the source", and the same file may open on one try and not on the next. One such case is fixed in Review-MD itself: the parser library merged neighbouring pieces of text with one array splice per piece, which made a paragraph of many thousands of lines (or a long link title, address or code-fence info line) take either a fraction of a second or several seconds at random; `src/doc/linear-text.ts` keeps that merging linear without changing what is parsed. The rest is the parser library's own and is to be reported to its maintainers.

`test/e2e/render.spec.ts` and `test/e2e/hostile-input.spec.ts` check the document view under the app's real security policy, and `test/e2e/own-key-built.spec.ts` runs "Your own key" on the built app and vault under theirs. `npm run test:e2e` first builds the app and the vault (with the test origins, in `test/e2e/global-setup.ts`) and those specs serve `dist/client/` and `dist/vault/` from the test addresses, so running it overwrites `dist/`; run `npm run build` again before `npm run deploy` (the deploy script does that for you). The served policy also reports any violation to a test-only address, so problems inside the parse Worker are caught too. `hostile-input.spec.ts` opens hostile documents (megabyte-sized, generated in the test) and fails if the page's main thread is ever blocked for 1.5 seconds or more while a file opens, scrolls, switches view, shows a block's HTML, follows a link inside the document or takes a click or a Tab. It takes the largest of three measurements: long tasks, long animation frames (which include the browser's style, layout and paint work) and the gaps in a 4-millisecond heartbeat timer, because each of the first two misses some freezes; before reading them it waits for two animation frames and a timer tick, so work that is still running is counted too (the spec tests this on itself with a deliberate 2-second freeze). The Source view's first draw and every return to it are held to half a second on the densest text it colours. It also fails if a document at the drawing limit, of the kinds that are heaviest to draw, takes 1 second or more, and it checks with a browser trace that opening a document lays it out once. It prints what it measured as a `LONGTASKS` line. The whole spec takes several minutes.

Installs run with `ignore-scripts=true` (see `.npmrc`). No package needs an install script right now; if one ever does, it will be listed here.

## Host your own copy

You need a free Cloudflare account and Node 24 or newer.

**The two Workers.** `review-md` is the app: the page, plus `/api/*` for signing in and talking to GitHub (`wrangler.jsonc`). `review-md-vault` (`vault/wrangler.jsonc`) is the vault: two small pages, `keys.html` (where you save your own key) and `gateway.html` (the app frames it to use the key). It serves nothing else and answers 404 everywhere else.

**The same-site rule.** The app and vault must be same-site. Use one domain and its `vault.` subdomain, two Workers on the same account's `workers.dev` subdomain, or two ports on `localhost`. Browsers split off a frame's stored data when the two sites differ, which would cut the app off from your key. Avoid sharing the account's `workers.dev` subdomain with Workers you do not trust.

**Rate limits.** `wrangler.jsonc` gives the app three rate limits, with the namespace ids `1001`, `1002` and `1003`. Cloudflare shares a limit's count between every Worker in one Cloudflare account that uses the same id. So each copy of Review-MD in an account needs its own ids: if the account already runs another copy, or any other Worker that uses those ids, change the three `namespace_id` values in `wrangler.jsonc` (the top-level `ratelimits`, not the `e2e` block, which only runs on your computer) to positive whole numbers that nothing else in the account uses. Otherwise the copies use up each other's limits.

**Steps**

1. `npm ci`
2. `npx wrangler login` (opens your browser to sign in to Cloudflare).
3. Choose the two addresses and deploy. Both are baked into the build, so set both every time. They must be real `https://` addresses with nothing after the host name (no path such as `/app`); `npm run deploy` refuses `localhost`, plain `http://` and an address with a path, a `?` or a `#`.

   On `workers.dev` (Worker names are `review-md` and `review-md-vault`; your subdomain is shown in the output of the first deploy, and in the Cloudflare dashboard under Workers & Pages):

   ```bash
   # bash
   REVIEWMD_APP_ORIGIN=https://review-md.<your-subdomain>.workers.dev \
   REVIEWMD_VAULT_ORIGIN=https://review-md-vault.<your-subdomain>.workers.dev \
   npm run deploy
   ```

   ```powershell
   # PowerShell
   $env:REVIEWMD_APP_ORIGIN='https://review-md.<your-subdomain>.workers.dev'
   $env:REVIEWMD_VAULT_ORIGIN='https://review-md-vault.<your-subdomain>.workers.dev'
   npm run deploy
   ```

   On your own domain, give the vault a subdomain of it and attach both Workers to those names in the Cloudflare dashboard (or add routes to the two `wrangler` files):

   ```bash
   REVIEWMD_APP_ORIGIN=https://reviewmd.example.com \
   REVIEWMD_VAULT_ORIGIN=https://vault.example.com \
   npm run deploy
   ```

   The first time, you do not yet know your `workers.dev` subdomain. Deploy once with any `https://` placeholder, read the subdomain from the output, then deploy again with the real addresses.
4. Open the app. **"Your own key" works now, with no secrets at all.** Visitors save their own GitHub key in the vault and it never reaches the app's server.
5. Optional, for **"Sign in with GitHub"**: run `node scripts/setup-github-app.mjs --prod --url https://reviewmd.example.com` (use your app's address; it must be `https://`). It opens your browser, has GitHub create a GitHub App for you, and then stores four Worker secrets on the app: `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_SLUG` and `SESSION_KEY` (a random value it makes for you). It never prints them. Then, on the app's settings page on GitHub, check that expiring tokens are on, that "Request user authorization during installation" is off and that the webhook is off, and install the App on the repositories you want to review (the script prints this checklist). Redeploy with `npm run deploy` so the Worker picks up the secrets. The button appears only when all four secrets are set and `SESSION_KEY` is usable. `SESSION_KEY` must be 32 random bytes written as unpadded base64url: 43 characters of letters, digits, `-` and `_`. The script makes one in that form. To make one yourself, run `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` (not `openssl rand -base64 32`, whose `+`, `/` and `=` the Worker refuses). `SESSION_KEY_PREVIOUS` is optional and lets you rotate the session key without signing everyone out: put the old value in `SESSION_KEY_PREVIOUS`, a new one in `SESSION_KEY`, and remove `SESSION_KEY_PREVIOUS` once the old sign-ins have run out (30 days at most). It must have the same form; if either key is not usable, "Sign in with GitHub" is switched off until it is fixed, rather than signing people out.
6. Check the result: `node scripts/check-deploy.mjs --app https://<app address> --vault https://<vault address>`. It prints `deploy checks passed`, or says what is wrong. It checks that the two addresses are the same site (it knows the common shared hosts such as `workers.dev`, `pages.dev` and `github.io`, and country domains such as `co.uk`), that the app's pages carry exactly this version's security policies (the one that frames only this vault included), report address and permissions, that the diagram sandbox (`/sandbox/mermaid`) carries only its own policy, that the vault answers 404 for everything but its two pages, and that each of those carries exactly this version's policy: the hidden page (`gateway.html`) may be framed only by the app, and the Keys page (`keys.html`) not at all. Run it with the same two addresses you deployed with.

**If `check-deploy` reports a 307 from the vault:** Cloudflare redirects `keys.html` to `/keys` unless the assets setting `html_handling` is `"none"`. The vault's config already sets it; if you edited the file, put it back.

**Updating.** Pull the new code, run `npm ci`, and run the same `npm run deploy` with the same two addresses, then `check-deploy` again. Secrets stay in place, so you do not repeat step 5.

## Browsers

"Sign in with GitHub" uses ordinary secure cookies and is meant to work in every current browser, Safari included; the CI runs its automated tests in Chromium, Firefox and WebKit (Safari's engine). **"Your own key" does not work in Safari yet**: Safari keeps a framed page's stored data apart from the same page opened on its own, so the app cannot see a key saved in the vault window. Use Chrome or Edge for "Your own key", or use "Sign in with GitHub" in Safari. "Your own key" in Firefox is not confirmed yet: its tests are written to run there, but they have not had a passing Firefox run, so treat it as untested until they do. The same is true of every browser on iPhone and iPad. In those browsers the sign-in page and the Keys window say so.

**"Your own key" locks when Review-MD closes.** Unlocking lasts up to 8 hours while a Review-MD tab or the Keys window stays open. Closing the last one, or reloading your only Review-MD tab, locks the keys, and you unlock again with your passkey or passphrase. Nothing that can unlock the keys is stored in the browser. An older-style key is never saved at all: it is kept only until the keys lock. Signing out of "Your own key" locks the keys and asks, in the Keys window, whether to erase them too. In "Sign in with GitHub" mode, **Sign out** ends the session in this browser and asks GitHub to cancel its token; **Sign out everywhere** asks GitHub to remove Review-MD's access on every device, and says so when GitHub did not confirm it. `SECURITY.md` has the details.

## Running the browser tests

`npm run test:e2e` runs the tests in Chromium, Firefox and WebKit (Safari's engine). Install them once with `npx playwright install chromium firefox webkit` (on Linux add `--with-deps`, as CI does). To run only some, set `RMD_BROWSERS` to a comma list, for example `RMD_BROWSERS=chromium,webkit npm run test:e2e` (in PowerShell: `$env:RMD_BROWSERS='chromium,webkit'`). Some tests hold the page to the design's time limits (for example, no freeze longer than 1,500 ms). CI runs on a slower shared machine and sets `RMD_E2E_TIME_FACTOR=2`, which doubles those limits there; leave it unset on your own machine, where the design's limits apply. When a CI run fails, its `test-results` folder (traces and screenshots) is kept with the run as a download for 14 days.

Some tests skip, or are marked "fixme", on purpose:

- A few tests check things only Chromium has (Trusted Types, the virtual passkey device, clipboard permission grants, the reporting feature, the installed Chrome check, browser traces and long-animation-frame timings, launching a second Chromium with its own flags). They skip in the other two browsers.
- A few tests run in Chromium only because the browser makes no difference to what they check, and one run is enough: GitHub refusing a line comment, two owners' keys, and "Your own key" on the built app and vault.
- "Your own key" sign-in is "fixme" on WebKit because of the Safari limit above.
- In Firefox, opening a file of 20,000 paragraphs and 5,000 horizontal rules that carries 5,000 comments is "fixme": it took 2.7–3.5 seconds on CI, against the 1.5-second limit. It is left for the next milestone.
- In Firefox, opening a file whose 16,666 short lines make up one paragraph, carrying 5,000 comments, is "fixme" too: it took 5.7–6.5 seconds on CI. It is left for the next milestone, with the case above.
- "Sign in with GitHub" tests skip on WebKit: Safari will not send the secure sign-in cookie back over plain `http://localhost`, which is all the test setup uses. The hosted app is `https`, so this is only a testing gap.
