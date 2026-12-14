# Review-MD project rules

- Design spec: `docs/superpowers/specs/2026-12-01-reviewmd-design.md`. Plan: `docs/superpowers/plans/2026-12-02-reviewmd-m0-m1-review-tool.md`.
- `shared/` imports nothing from `node_modules` (the vault bundle and the Worker both use it).
- Security pins: `@milkdown/*` 7.23.1 (never below 7.21.3), `prosemirror-view` >= 1.42.3, `dompurify` >= 3.4.17, `mermaid` >= 11.16.1, `@cloudflare/vite-plugin` 1.x, `wrangler` 4.x. Exact versions only; `npm ci` only.
- Every GitHub call goes through the gateway operation catalog; the client never sends query text.
- Never log tokens, cookies, request bodies, GraphQL variables, or paths/query strings of `/api/*`. Errors are `{ code, message, requestId }` with generic messages.
- User-facing copy is plain language: no "PAT", "OAuth" or "hunk".
- Keep the README's run instructions accurate whenever scripts or setup change.
