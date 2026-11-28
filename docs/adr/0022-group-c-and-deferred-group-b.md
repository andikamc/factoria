# 0022. Group C and the deferred group B changes from the app-needs review

- **Status:** Accepted (2026-11-25, approved by the maintainer)
- **Date:** 2026-11-25
- **Amends:** the locked contracts of `@factoria-js/core`, `@factoria-js/console`, `@factoria-js/auth`, `@factoria-js/storage`, `@factoria-js/database`, `@factoria-js/testing`, `@factoria-js/reports` and `@factoria-js/security` ([ADR 0006](0006-monorepo-tooling-and-locked-contracts.md)).

## Context

[ADR 0021](0021-group-b-additive-contract-changes.md) left six items for later records, because each changes a type many apps read, a stored schema, or the sign-in path. This record covers those deferred group B items (listed in ADR 0021 decision 6), plus the first group C items from the same review. Every change here is additive: an optional member, an optional option, or a new export. Defaults are unchanged, and no existing valid call changes its result.

## Decision

1. **`@factoria-js/core`.** `FactoriaConfig.plugins` may be a function of the validated env, resolved after `loadEnv`. The array form is unchanged.
2. **`@factoria-js/core` and `@factoria-js/console`.** Env rules take optional `description` and `group`. `fct env:example` writes or checks `.env.example` from the definition and never reads secret values.
3. **`@factoria-js/auth`.** `oidcGuard()` gains `handleCallbackResult(ctx)`, which resolves a refusal (FCT_E095 raised while checking the callback) as `{ refused: true, reason }` and signs nobody in; an error from the user lookup or the login still throws. `handleCallback()` is unchanged. A `onRefuse` option was not added: widening `handleCallback()`'s result would break existing `const { user, claims } = …` callers, and an option that cannot change the result type would do nothing.
4. **Deferred: `UserProvider.create` and an `auth:user` command.** A console command cannot reach the app's user provider: the guards keep it in a closure and nothing registers it in the container. The console has no hidden-input prompt either. Both need a change to how the auth plugin exposes its provider, in a later record.
5. **`@factoria-js/storage`.** `storeUploads` takes `key`, `visibility`, `signal` and `checksum`. `setVisibilityMany` runs with dry-run by default. `quarantine` and `restoreQuarantine` copy, verify and write a manifest, and only then delete.
6. **`@factoria-js/database`.** `pageClientSql` pages, searches and filters a client statement with validated, quoted identifiers and bound values. `copyRange` copies a key range between databases in keyset batches, validates count, min and max, and runs dry-run by default.
7. **`@factoria-js/testing`.** `expectGolden` (canonical JSON golden files) and `fakeHttpServer`.
8. **`@factoria-js/reports`.** `stage` and `meta` on tracked export runs, through a separate migration `reportsStageMigration()`. Without that migration, `stage()` and `meta()` are no-ops with one warning, so existing apps keep working.
9. **`@factoria-js/security`.** `signToken` and `verifyToken`: HMAC-SHA256 with expiry and expected claims. A secret shorter than 32 characters is refused, with no fallback key.
10. **Not included.** Each of these needs its own record: datatable over raw SQL and `lookupPage`, multi-sheet tracked exports, a file registry table, `zipFromUrls`, starter views and client scripts, a starter worker and release workflow, translatable spreadsheet read errors, and reading cell styles back, and the `auth:user` command (decision 4).

## Consequences

- Positive: the gaps close in the framework, and every change is additive.
- Negative: each app adds a migration step to use `stage` and `meta`.
- Negative: `pageClientSql` wraps client SQL as a derived table, so a statement the engine cannot wrap fails.
- Negative: quarantine doubles storage use until the files are restored or cleaned up.
