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

Other commands: `npm test`, `npm run typecheck`, `npm run lint`, `npm run build`. `npm run test:contract` runs live checks against a GitHub test org and does nothing unless you set it up; see `contract/README.md`.

Without `REVIEWMD_APP_ORIGIN` and `REVIEWMD_VAULT_ORIGIN` set, builds and dev servers use the local addresses above. `npm run deploy` refuses to run unless both are set to real `https://` addresses (not `localhost`).

Installs run with `ignore-scripts=true` (see `.npmrc`). No package needs an install script right now; if one ever does, it will be listed here.

## Host your own copy

Coming in a later task.
