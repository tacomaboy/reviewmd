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

Opening a Markdown file from a pull request shows it as a read-only document (Rendered) or as plain text (Source). The file is first parsed in a background Worker, with a 1 MiB size cap and a time limit of 2 seconds plus 2 milliseconds per KiB of the file, and the page draws the document that Worker built; it never parses Markdown itself. A file over 1 MiB is not shown here and links to GitHub. A file that takes too long to parse, whose drawing would take more than 50,000 page elements, that nests more than 80 levels deep in the page, or that carries more than 4 MiB of link, title and other attribute text gets a short notice instead of the document; the notice offers "Show the source", which opens the file as plain text (only the lines on screen are drawn, so a large changelog stays readable), a link to GitHub and, when the parse ran out of time, "Try again". Tables and footnotes are drawn as GitHub draws them: table cells beyond the header's width and footnote definitions nothing refers to are left out of the Rendered view (they are still in Source). Raw HTML, math and front matter are shown as labelled boxes and kept as written; a raw HTML preview draws only the elements and attributes GitHub draws for the same file, and a preview that would lose any of the block's text is not shown at all. A raw HTML block's own source sits behind a closed "Show the HTML" control and is drawn only when opened (its first 20,000 characters; the rest is in Source). `src/doc/` must never build HTML from strings: ESLint refuses `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `DOMParser` and `dangerouslySetInnerHTML` there. The one exception is inside the sanitizer (`src/doc/sanitize.ts`): to check that a preview lost no text it parses the block a second time with `DOMParser`, into a document that is never drawn, runs nothing and loads nothing, and reads only its text; that string goes through the `reviewmd-inert` Trusted Types policy.

Security note (an accepted limit): the browser's own layout of very long text can still keep a tab busy for seconds, for example one paragraph or one code line of tens of thousands of characters that switch between left-to-right and right-to-left writing, one very long unbroken word in a script such as Arabic or Thai, or a raw HTML table whose cells each span hundreds of columns. GitHub's own page pays the same cost for the same file, so ReviewMD does not refuse such files; it lays each document out once, as GitHub does, and never draws text GitHub would not draw (hidden table cells, unreferenced footnotes, a raw HTML block's source). `hostile-input.spec.ts` records these cases without holding them to its time limit. A second accepted limit: some Markdown still costs the parser more than its size suggests (tens of thousands of unclosed `[](` in one paragraph, for example). That work happens in the background Worker and never blocks the page; when it runs past the time limit the file gets the notice above, with "Try again" and "Show the source". One such case is fixed in ReviewMD itself: the parser library merged a long paragraph's text with one array splice per line, which made a paragraph of many thousands of lines take either a fraction of a second or several seconds at random; `src/doc/linear-text.ts` keeps that work linear without changing what is parsed.

`test/e2e/render.spec.ts` and `test/e2e/hostile-input.spec.ts` check the document view under the app's real security policy. `npm run test:e2e` first builds the app (with the test origins, in `test/e2e/global-setup.ts`) and those specs serve `dist/client/` from the test address, so running it overwrites `dist/`; run `npm run build` again before `npm run deploy` (the deploy script does that for you). The served policy also reports any violation to a test-only address, so problems inside the parse Worker are caught too. `hostile-input.spec.ts` opens hostile documents (megabyte-sized, generated in the test) and fails if the page's main thread is ever blocked for 1.5 seconds or more while a file opens, scrolls, switches view or shows a block's HTML. It takes the largest of three measurements: long tasks, long animation frames (which include the browser's style, layout and paint work) and the gaps in a 4-millisecond heartbeat timer, because each of the first two misses some freezes. It also fails if a document at the drawing limit, of the kinds that are heaviest to draw, takes 1 second or more, and it checks with a browser trace that opening a document lays it out once. It prints what it measured as a `LONGTASKS` line. The whole spec takes several minutes.

Installs run with `ignore-scripts=true` (see `.npmrc`). No package needs an install script right now; if one ever does, it will be listed here.

## Host your own copy

Coming in a later task.
