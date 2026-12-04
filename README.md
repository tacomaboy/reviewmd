# ReviewMD

Review the Markdown in a GitHub pull request as a rendered document, with comments in the margin.

One repo, two Cloudflare Workers: the app (the page plus `/api/*`) and the vault (a separate site on its own address that holds your key).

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

Without `REVIEWMD_APP_ORIGIN` and `REVIEWMD_VAULT_ORIGIN` set, builds and dev servers use the local addresses above. Both addresses are baked into the app at build time (the app needs the vault's, the vault needs the app's), so set them the same way for `npm run dev`, `npm run build` and `npm run deploy`. `npm run test:e2e` starts both on their own ports (5273 and 5274) and sets them for you. It also starts a fake GitHub (`test/mock-github`, port 5199) that the test Worker talks to, and writes `.dev.vars.e2e` with fake App values and a fresh random `SESSION_KEY` each run, so no real GitHub account, key or secret is involved (the file is git-ignored; the fake GitHub is test-only and is never part of a build; after `npm run build`, `npm test` fails if `dist/` mentions it). The Worker only sends tokens to `https://` GitHub addresses; plain `http://localhost` is accepted only when the app itself runs on localhost. `npm run deploy` refuses to run unless both are set to real `https://` addresses (not `localhost`).

Opening a Markdown file from a pull request shows it as a read-only document (Rendered) or as plain text (Source). The file is first parsed in a background Worker with a 2-second limit and a 1 MiB size cap, and the page draws the document that Worker built; it never parses Markdown itself. A file over either limit, or one whose drawing would take more than 50,000 page elements or that nests more than 100 levels deep, is not shown here and links to GitHub instead. Raw HTML, math and front matter are shown as labelled boxes and kept as written; a raw HTML preview draws only the elements and attributes GitHub draws for the same file. `src/doc/` must never build HTML from strings: ESLint refuses `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `DOMParser` and `dangerouslySetInnerHTML` there.

Security note (an accepted limit): the browser's own layout of very long text can still keep a tab busy for seconds, for example one paragraph of tens of thousands of characters that switch between left-to-right and right-to-left writing, or one very long unbroken word in a script such as Arabic or Thai. GitHub's own page pays the same cost for the same file, so ReviewMD does not refuse such files; `hostile-input.spec.ts` records these cases without holding them to its time limit.

`test/e2e/render.spec.ts` and `test/e2e/hostile-input.spec.ts` check the document view under the app's real security policy. `npm run test:e2e` first builds the app (with the test origins, in `test/e2e/global-setup.ts`) and those specs serve `dist/client/` from the test address, so running it overwrites `dist/`; run `npm run build` again before `npm run deploy` (the deploy script does that for you). The served policy also reports any violation to a test-only address, so problems inside the parse Worker are caught too. `hostile-input.spec.ts` opens hostile documents (megabyte-sized, generated in the test) and fails if the page's main thread is ever blocked for 1.5 seconds or more (it watches both long tasks and long animation frames, which include the browser's style, layout and paint work), or if a document at the drawing limit, of the kinds that are heaviest to draw, takes 1 second or more; it prints what it measured as a `LONGTASKS` line.

Installs run with `ignore-scripts=true` (see `.npmrc`). No package needs an install script right now; if one ever does, it will be listed here.

## Host your own copy

Coming in a later task.
