# 0025. App requests and the remaining group C items

- **Status:** Accepted (2026-11-25, approved by the maintainer when the work was requested)
- **Date:** 2026-11-25
- **Amends:** the locked contracts of `@factoria-js/database`, `@factoria-js/spreadsheet`, `@factoria-js/reports`, `@factoria-js/storage`, `@factoria-js/auth` and `@factoria-js/console` ([ADR 0006](0006-monorepo-tooling-and-locked-contracts.md)).

## Context

Apps asked for two things: JSON columns returned as objects, and Excel print settings. ADR 0024 left the remaining group C items for later records: multi-sheet exports, a file registry, `zipFromUrls`, and a starter worker, release workflow and client helpers. This record covers those requests and items, plus two small notes: a lazy guard's error code, and the error code of a failed export run. Every change is additive; defaults are unchanged.

## Decision

1. **`@factoria-js/database`.** A connection option `json: 'text' | 'object'`, default `'text'` (unchanged). With `'object'`, JSON columns come back parsed; invalid JSON stays text. `DbValue` is not widened. `rowOf(row).json(key)` reads either form.
2. **`@factoria-js/spreadsheet`.** `WorksheetOptions.print` sets orientation, paper size, fit to width and height, margins, the header row to repeat, grid lines and centring. The writer emits them in the order Excel requires. Without `print`, the output is unchanged. `zipFromUrls()` and `zipEntryName()` are added.
3. **`@factoria-js/reports`.** `defineExport({ sheets })` writes several sheets, each with its own columns and queries, through the optional `ExportSink.sheet()`. A writer without `sheet()` refuses sheets at definition time. Single-sheet exports are unchanged. `ExportRun.errorCode` is read from the run's meta when `reportsStageMigration` has run.
4. **`@factoria-js/storage`.** A `@factoria-js/storage/registry` subpath with `fileRegistryMigration()` and `defineFileRegistry()`. `@factoria-js/database` is an optional peer, used only by that subpath.
5. **`@factoria-js/auth`.** A `lazyGuard` whose factory builds a guard of another kind fails with `FCT_E024` (500), not `FCT_E093` (401).
6. **`@factoria-js/console`.** `fct new` writes `bin/worker.ts` and `.github/workflows/release.yml`. The release workflow validates the tag, passes it through `env`, and reads credentials from secrets via stdin. In the web kit it also writes `public/app.js` with `data-confirm` and `data-stream`.

## Consequences

- Positive: those requests are met in the framework, and every change is additive by default.
- Negative: the file registry is a second place where file metadata lives, besides the disk.
- Negative: the release workflow needs a repository variable and two secrets.
- Negative: the print setup was not opened in Excel by the framework's checks.
- Neutral: the exact shape of each item may differ slightly where the code required it; the package READMEs are the reference.
