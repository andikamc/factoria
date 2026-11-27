# 5. Package map

## Core

| Package | Contents |
|---|---|
| `@factoria/core` | Container + `inject()`, providers, lifecycle, typed config, validated env, events, built-in JSON logger ([ADR 0006](../adr/0006-monorepo-tooling-and-locked-contracts.md)), errors, hashing and encryption; process roles, command definitions, async helpers and redaction utilities |
| `@factoria/http` | HttpKernel, router with aliases and inherited error formatting, middleware, HttpContext, response helpers, default security headers, built-in **`node` driver** |
| `@factoria/validator` | Schema → type; also accepts any **Standard Schema** (Zod, Valibot, ArkType) |
| `@factoria/database` | Connection manager, query builder, schema builder, migrations, seeders; client SQL paging/search and range-copy utilities; drivers for **PostgreSQL** (`pg`), **MySQL/MariaDB** (`mysql2`, session time zone and extra `mysql2` options configurable), **SQLite** (`node:sqlite`, no native dependency). Drivers are lazy-loaded; unused drivers are never imported. SQL Server and Oracle (separate packages) plug in through optional dialect hooks for queries and schema DDL ([ADR 0014](../adr/0014-dialect-hooks-for-more-engines.md)) |
| `@factoria/orm` | ORM: models, relations, scopes, hooks, pagination, factories |
| `@factoria/console` | `fct` CLI, generators, `fct add` recipes and codemods, `fct upgrade`, hooks installer, REPL, `fct build` (`--docker`, `--sea`) and `fct start` (`--permission`) |
| `@factoria/testing` | `createTestApp()`, in-process HTTP test client, cookie-client `actingAs()`, fake/spy databases, log capture, hook recording, events fake, `fakeTime()`. Real engines come from `@factoria/database/conformance` (docker CLI, [ADR 0009](../adr/0009-database-engines-through-docker-cli.md)) |


## Optional — added per app

Each is a normal workspace dependency registered in `factoria.config.ts`. `fct add` installs and configures `http`, `validator` and `testing` today; the other packages do not ship a recipe yet, so they are added by hand (install, then register the plugin).

| Group | Packages |
|---|---|
| Server | `@factoria/fastify` (+ `fastify`), `@factoria/hono` (+ `hono`, `@hono/node-server`) |
| Database | `@factoria/mssql`, `@factoria/oracle`, `@factoria/libsql` (Turso), `@factoria/mongodb` (separate ODM, not the SQL builder) |
| Search | `@factoria/search` (built-in `database` driver), `@factoria/meilisearch`, `@factoria/typesense`, `@factoria/opensearch` |
| Other APIs | `@factoria/graphql`, `@factoria/grpc` (optional plugins) |
| View | `@factoria/template`, `@factoria/vite`, `@factoria/inertia`, `@factoria/vue`; the `@factoria/view` contract is pulled in automatically |
| Web | `@factoria/session`, `@factoria/security` (CSRF, CORS, rate limiting; header policy overrides such as a custom CSP), `@factoria/form-trap` (honeypot field and minimum fill time against form spam bots, inspired by spatie/laravel-honeypot) |
| Tooling | `@factoria/lsp` (language server for `.tpl.html`, used by the VS Code extension) |
| Features | `@factoria/auth`, `@factoria/cache`, `@factoria/queue`, `@factoria/scheduler`, `@factoria/mail`, `@factoria/notifications`, `@factoria/storage` (Laravel-level `Filesystem`, Azure Blob and ADLS Gen2 disks, copy and move, metadata, directories, visibility, downloads, scoped and read-only disks, `fake()`; [ADR 0018](../adr/0018-generic-app-features-and-storage-api.md); a `files` registry table in the `/registry` subpath, [ADR 0025](../adr/0025-app-requests-and-remaining-group-c.md)), `@factoria/http-client`, `@factoria/webhooks`, `@factoria/payment`, `@factoria/broadcast` (WebSocket/SSE fan-out), `@factoria/i18n`, `@factoria/flags`, `@factoria/env-crypt`, `@factoria/openapi` (route/document metadata and a strict-CSP HTML reference), `@factoria/health`, `@factoria/sentry` (Sentry error reporting for server faults, `@sentry/node` as a peer), `@factoria/inspector`, `@factoria/tenancy`, `@factoria/admin`, `@factoria/mcp` |
| Spatie-inspired | Separate implementations, each crediting its Spatie original: `@factoria/access` (roles and permissions; spatie/laravel-permission), `@factoria/activity-log` (explicit business-event log; spatie/laravel-activitylog), `@factoria/page-cache` (whole-response cache; spatie/laravel-responsecache), `@factoria/sitemap` (sitemap XML from data, no crawler; spatie/laravel-sitemap), `@factoria/taggable` (polymorphic tags; spatie/laravel-tags), `@factoria/dto` (typed data objects; spatie/laravel-data), `@factoria/collect` (array helpers; spatie/laravel-collection-macros), `@factoria/image-optimizer` (runs installed optimizer binaries; spatie/image-optimizer) |
| Reporting | `@factoria/reports`: tracked exports (`export_runs`, CSV writer options and NDJSON writer, split exports with digests, idempotency and bounded waits, multi-sheet exports through `xlsxWriter()`), stale sweeper, SSE progress; staged imports with resume and rollback (`import_batches`, `import_batch_rows`, `import_row_changes`), declared-only filter DSL, server-side datatable protocol with per-column search, datasets and widget queries with per-dialect date grains. `@factoria/spreadsheet`: streaming XLSX writer and reader with no runtime dependency, out-of-range date serials kept numeric, pictures in cells (clickable when the cell has a link) with a bounded picture loader, and picture columns in `xlsxWriter()` for tracked exports ([ADR 0019](../adr/0019-spreadsheet-pictures.md)); print setup per sheet and `zipFromUrls()` ([ADR 0025](../adr/0025-app-requests-and-remaining-group-c.md)); implements the `reports` writer contract (`ExportWriter.open`) through its `/reports` subpath |
| Shared backends | Cache, queue, broadcast, sessions and search ship a built-in `database` driver, so no extra server is needed. There is no Redis driver yet |

Every extension package exports a **plugin** (registered at runtime). A package can also ship a **recipe**, the default export of its `./recipe` subpath made with `defineRecipe()`, which `fct add` reads to install and configure it; only the built-in recipes exist so far.
