> [!NOTE]  
> This guide assumes you're upgrading from *Chronos Framework v2.x* to *Chronos Framework v3.0*—a major release with breaking changes in module resolution and state management.

> [!TIP]  
> Run `chronos migrate --dry-run` before applying changes to preview affected files and avoid unintended side effects.

> [!IMPORTANT]  
> The legacy `@chronos/core` package has been fully removed—migrate all imports to `@chronos/engine` and update your dependency tree accordingly.

> [!WARNING]  
> Custom middleware hooks now require explicit `next()` calls; omitting them will silently halt request processing starting in v3.0.1.

> [!CAUTION]  
> Legacy `StorageAdapter` interfaces are deprecated—implement `AsyncStorage` or use the built-in `FilesystemAdapter` to avoid runtime failures.

> [!NOTE]  
> Session serialization has switched from JSON to MessagePack by default; restore legacy behavior via `config.session.format = 'json'`.

> [!TIP]  
> Use `chronos debug:config` to inspect the resolved configuration tree and catch overrides introduced in migration.

> [!IMPORTANT]  
> All route handlers must now return a `Promise<Result>`; synchronous returns will trigger a runtime warning and fallback behavior.

> [!WARNING]  
> The `useAuth()` hook now enforces role-based guards by default—ensure your test fixtures include required `roles` metadata.

> [!CAUTION]  
> Template rendering engine upgraded to Astro-compatible syntax—`{{ expressions }}` are now `{$ expressions $}`.

> [!NOTE]  
> CLI output now includes a migration summary—save it with `chronos migrate --json > migration-report.json` for audit trails.

> [!TIP]  
> For large codebases, enable incremental migration mode via `MIGRATION_STRICT=false chronos dev`.

> [!IMPORTANT]  
> WebSocket event names are now namespaced—`on('message')` becomes `on('chat:message')`; review `event-map.json` in the migration assets.

> [!WARNING]  
> Environment variable resolution changed: `process.env.FOO` must now be declared in `chronos.schema.yaml` or it’s ignored at runtime.

> [!CAUTION]  
> Static asset fingerprints are no longer auto-generated—run `chronos build --fingerprint` to retain cache-busting behavior.
