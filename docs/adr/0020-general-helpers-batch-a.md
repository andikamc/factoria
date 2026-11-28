# 0020. General helpers for apps (batch A)

- **Status:** Accepted (2026-11-25, approved by the maintainer; the code shipped in the 2026-11-25 release)
- **Date:** 2026-11-25
- **Amends:** the locked contracts of `@factoria-js/validator`, `@factoria-js/storage`, `@factoria-js/testing` and `@factoria-js/spreadsheet` ([ADR 0006](0006-monorepo-tooling-and-locked-contracts.md)).

## Context

A review on 2026-11-24 of what real apps build for themselves listed generic code the framework did not have. Fifty-five of those findings were checked against the framework source on 2026-11-25; 52 were real gaps. This record covers the first batch: the twenty small additions that need no new dependency between packages and no new error code.

[ADR 0006](0006-monorepo-tooling-and-locked-contracts.md) requires a record for every change to a package's `src/contracts.ts`. Four of the additions change a contract file. The others add exports outside the contract files and are listed here so one record describes the whole batch.

One finding was a defect, not a missing helper: `{{ value }}` in a template HTML-escapes its output, so JSON printed inside a `<script>` element arrives with `&quot;` for every quote, and browsers do not decode entities there. A page that passed data to a script this way could not parse it.

## Decision

1. **Contract additions.** We will add these members. Each is optional or new, and no existing member changes type.

   | Package | Addition |
   |---|---|
   | `@factoria-js/validator` | `SchemaBuilder.dateOnly()` and `SchemaBuilder.dateRange()`, with the types `DateOnlySchema`, `DateRangeSchema` and `DateRangeOptions` |
   | `@factoria-js/storage` | `Disk.keyFromUrl?()` and `S3DiskOptions.publicUrl?` |
   | `@factoria-js/testing` | `LogCapture.waitFor()` |
   | `@factoria-js/spreadsheet` | `ColumnDefinition.as?` |

   `LogCapture.waitFor()` is a required member. The framework's `captureLogs()` is the only implementation of `LogCapture`, so no application code has to change.

2. **`@json(expr)` in `@factoria-js/template`.** We will add a directive that prints `JSON.stringify(expr)` without HTML escaping, with `<`, `>`, `&`, U+2028 and U+2029 written as JavaScript unicode escapes, so the output cannot close a `<script>` element. `{{ }}` and `{!! !!}` are unchanged. `@json` is for script content only; attributes keep using `{{ }}`.

3. **Dates in `@factoria-js/validator`.** `dateOnly()` accepts `YYYY-MM-DD` and returns a `Temporal.PlainDate`. A date that does not exist, such as `2026-02-31`, is an issue and is never moved to another day. `dateRange({ maxDays })` checks a `{ from, to }` pair and counts the span inclusively.

4. **Public URLs in `@factoria-js/storage`.** `publicUrl` changes what `url()` returns for an S3 disk. Presigned URLs keep using the bucket endpoint. `keyFromUrl()` is the exact inverse of `url()` and returns `undefined` for another origin, a non-canonical escape, or a key that `normalizePath` refuses. `restrictVisibility(disk, { publicPrefixes })` refuses an explicit request to make a file public outside the listed prefixes, and forwards every other operation.

5. **Helpers that add no dependency.** To keep each package's peer dependencies as they are:
   - `connectionSpecSchema` in `@factoria-js/database` is a hand-written Standard Schema, not built with `@factoria-js/validator`.
   - `tempSqliteDatabase()` is exported from `@factoria-js/database/conformance`, not from `@factoria-js/testing`.
   - `directoryCheck(path)` in `@factoria-js/health` checks any directory, so health does not depend on the view or template packages.
   - `staticFile()` in `@factoria-js/http` has its own content-type table and does not import `@factoria-js/vite`.

6. **Shapes that differ from the audit's proposals.** Three were changed after reading the code:
   - `lazyGuard(kind, factory)` in `@factoria-js/auth` takes the guard's `kind` as its first argument, because `Guard.kind` is a required synchronous property and the `Guard` contract is not changed.
   - `assertTypedConfirmation(actual, expected, field?)` in `@factoria-js/security` is a function called in the handler, not a middleware, because middleware runs before the request body is parsed.
   - `rowOf()` in `@factoria-js/database` reports a value of the wrong type with `FCT_E075`.

7. **The remaining additions.** `formatBytes`, `formatDuration`, `redactText`, limits on `redact()` and `RootDirToken` in `@factoria-js/core`; `rowOf` and `databaseEnv` in `@factoria-js/database`; `ssePoll` in `@factoria-js/http`; `runWorker` in `@factoria-js/queue`; and `fct build --docker --check` in `@factoria-js/console`.

8. **Not included.** Additions that change an existing type or a default, and features that need a design of their own (copying a range between two databases, multi-sheet tracked exports, an object quarantine, a file registry, starter views), are left for later records.

## Consequences

- Positive: an application gets these helpers from the framework with tests, and stops carrying its own copies.
- Positive: every addition is additive. No existing call changes its result, no default changes, and no error code is added.
- Positive: JSON can be passed to a page script safely with `@json`.
- Negative: `Disk` gains one more optional member, so a custom disk lacks `keyFromUrl` until it implements it.
- Negative: `lazyGuard` reports a factory that builds a guard of another kind with `FCT_E093`, which is answered as 401. The cause is a configuration error, so the status can mislead during debugging. A dedicated code would need a change to `@factoria-js/core` and is left for a later record.
- Negative: `staticFile()` reads the whole file into memory and follows symbolic links inside its root, as `serveAsset` in `@factoria-js/vite` does. It is meant for small assets.
- Negative: `redactText()` recognises `key=value` pairs and URL passwords only. It does not find a secret written in any other form.
- Neutral: `restrictVisibility` guards explicit requests only. A disk whose default visibility is public is not changed by it.
- **Note (2026-11-25):** the `lazyGuard` status above was resolved by [ADR 0025](0025-app-requests-and-remaining-group-c.md): a guard of another kind now fails with `FCT_E024` (500), an existing code, so no core change was needed.
