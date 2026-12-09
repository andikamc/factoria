# 0026. Bundled runtime dependencies and batch 4

- **Status:** Accepted (2026-11-30, approved by the maintainer when the work was requested)
- **Date:** 2026-11-30
- **Supersedes:** decision 1 of [ADR 0018](0018-generic-app-features-and-storage-api.md), which made `@sentry/node` a peer dependency.
- **Amends:** the locked contracts of `@factoria-js/database`, `@factoria-js/sentry`, `@factoria-js/fastify`, `@factoria-js/spreadsheet`, `@factoria-js/security`, `@factoria-js/storage`, `@factoria-js/auth` and `@factoria-js/reports` ([ADR 0006](0006-monorepo-tooling-and-locked-contracts.md)).

## Context

An app built on Factoria had to list `pg`, `mysql2`, `@sentry/node` and `fastify` in its own `package.json` next to the `@factoria-js/*` package that uses them. Each one is a peer of exactly one framework package, and the app never imports it itself. Apps want to depend on framework packages only.

The pilot app also kept code the framework could own: a multi-row export header with merges, a CORS plugin for one domain suffix, abortable Azure listing and deletes, its own argv parser because token ids could start with `-`, a raw token-prune query, a hand-written migrator for the compiled image, a multipart helper for its 415 contract, a preview reader, and a split CSV writer.

## Decision

1. **Runtime libraries ship with their package.** `pg` and `mysql2` are `dependencies` of `@factoria-js/database`, `@sentry/node` of `@factoria-js/sentry`, and `fastify` of `@factoria-js/fastify`, with caret ranges so apps dedupe. The database drivers still load their client with `import()` only when a connection uses that engine, so a SQLite-only app never loads either. `scripts/dependency-guard.ts` allow-lists the three packages with their reasons. `sharp` stays out: libvips is LGPL-3.0, which `scripts/license-check.ts` refuses (ADR 0018, decision 6).
2. **`@factoria-js/spreadsheet`.** `WorksheetOptions` gains `headerRows`, `headerMerges` and `headerHeight`. The block is written at the top of every part, including each `Name (2)`; header rows never count as data rows. `autoFilter: true` starts at the column header row and `print.repeatHeader` repeats the whole block. `mergeCells()` refuses ranges outside the sheet, reversed ranges and overlaps (`FCT_E136`). `previewWorkbook()` adds `sheetCount`, counts `maxCellChars` in code points and takes `booleanCase`. The writer keeps emoji and other non-BMP text; only unpaired surrogates are removed.
3. **`@factoria-js/security`.** `CorsOptions` gains `originSuffixes` (https only, exact `URL.origin`), `paths` for the plugin's preflight, and `rejectUnlistedMethods`.
4. **`@factoria-js/storage`.** `ListOptions.signal` cancels `azure()` and `s3()` listings; `AzureDisk.delete()` takes a signal; `azure().putFile()` sends a small blob in one request and passes the signal while streaming; Azure failures carry `meta.errorCode`. Upload helpers refuse a request that is not `multipart/form-data` with 415, and take `checkExtension: false`.
5. **`@factoria-js/auth`.** Token ids never start with `-`. `pruneExpired()` also takes `{ before?, user? }`.
6. **`@factoria-js/database`.** With nothing configured and no files in `database/migrations`, `runMigrations()` uses `dist/database/migrations`. Explicit configuration is never redirected.
7. **`@factoria-js/reports`.** `writeSplitFiles()` writes rows to local part files with per-part rows, bytes and SHA-256, and removes them on error or abort. `csvWriter({ formatValue })` formats values before they are written.

## Consequences

- Positive: an app lists only `@factoria-js/*` for its database drivers, error reporting and HTTP server. the pilot app can drop about 1 000 lines once it upgrades.
- Negative: an app that uses only SQLite now downloads `pg` and `mysql2` (pure JavaScript, MIT, about 2 MB). They are never loaded.
- Negative: a non-multipart upload request is now 415 instead of 422. A client that matched on 422 for that case must accept 415.
- Neutral: an app that imports `pg`, `mysql2`, `@sentry/node` or `fastify` directly must still list it, as pnpm requires for any import.
