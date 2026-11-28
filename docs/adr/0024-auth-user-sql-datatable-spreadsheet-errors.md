# 0024. First user from the CLI, datatables over client SQL, and translatable spreadsheet errors

- **Status:** Accepted (2026-11-25, approved by the maintainer)
- **Date:** 2026-11-25
- **Amends:** the locked contracts of `@factoria-js/auth`, `@factoria-js/reports` and `@factoria-js/spreadsheet` ([ADR 0006](0006-monorepo-tooling-and-locked-contracts.md)).

## Context

ADR 0022 left the `auth:user` command and several group C items for later records. This record covers the ones that need no new package and no new dependency between packages: the first user from the CLI, DataTables and Select2 answers over a client statement, machine-readable spreadsheet read errors, and reading cell styles back for tests. Every change is additive; defaults are unchanged.

## Decision

1. **`@factoria-js/auth`.** `auth({ users })` takes the user provider that the CLI creates users through, bound as `auth.users`. `UserProvider.create` is optional. `fct auth:user --email … [--name …]` reads the password from stdin (`--password-stdin`) or from a terminal prompt with echo off, asked twice; it never accepts a password flag, refuses passwords under 8 characters, hashes with the app's hasher and prints only the new id.
2. **`@factoria-js/reports`.** `sqlDatatable(db, sql, options, request)` answers the DataTables protocol over a client statement through `pageClientSql`, with the visible, searchable and orderable columns listed by the app. `lookupPage(db, sql, options, request)` answers Select2-style lookups with `{ results, more, total }`. Filters are not part of the first version.
3. **`@factoria-js/spreadsheet`.** Every read error carries a stable `meta.reason` and the values its message uses; the read options take `messages(error)` to replace the English text, so an app can translate without the package depending on `@factoria-js/i18n`. `readCellStyles()` returns number format, bold, italic, fill and font colour per cell, for tests.
4. **Not included.** Multi-sheet tracked exports, a file registry table, `zipFromUrls`, starter views and client scripts, and a starter worker and release workflow. Each needs its own design.

## Consequences

- Positive: a deployment can create its first user without a password in the shell history; reporting apps stop hand-writing DataTables over raw SQL; spreadsheet errors can be shown in the user's language.
- Negative: `auth.users` is a second place to name the provider; an app that sets it to a different provider than its guards use creates users the guards cannot find. The README says to pass the same provider.
- Negative: the echo-off prompt needs a TTY with raw mode; in other environments `--password-stdin` is required.
- Neutral: the `messages` hook receives English defaults' inputs only; the reasons are part of the public contract from now on.
