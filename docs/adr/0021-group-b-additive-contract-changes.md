# 0021. Additive contract changes from the app-needs review (group B)

- **Status:** Accepted (2026-11-25, approved by the maintainer)
- **Date:** 2026-11-25
- **Amends:** the locked contracts of `@factoria-js/http`, `@factoria-js/session`, `@factoria-js/view`, `@factoria-js/reports` and `@factoria-js/console` ([ADR 0006](0006-monorepo-tooling-and-locked-contracts.md)).

## Context

The app-needs review (see [ADR 0020](0020-general-helpers-batch-a.md)) left a second group of findings that touch a package's public types or widen what an existing API accepts. ADR 0006 requires a record for each change to a `src/contracts.ts`. Each change here is additive: an optional member, an optional option, or input that was refused and is now accepted. No existing valid call changes its result, and no default changes.

## Decision

1. **`@factoria-js/http`.** `ServerConfig` gains an optional `errorFormat(problem, error, ctx)`. It runs after the 5xx log line and before the debug error page. It may return a `Response` (the answer), a `ProblemDetails` (answered as Problem Details), or `undefined` (the default path). A formatter that throws is logged and the default path is used. Without the option the error path is unchanged. New helpers `withQuery(path, query)` and `pageHref(ctx, patch)` build query strings; `route()` and `routeFrom()` keep their signatures.
2. **`@factoria-js/session`.** `Session` gains an optional `pull(key)`: it reads like `get()` and then forgets the key. Optional, so a custom session implementation still type-checks.
3. **`@factoria-js/view`.** `view()` takes an optional `helpers` record merged into every render, below shared data and render data. A name that collides with a built-in view helper is refused at setup. `ViewHelpers` is not changed.
4. **`@factoria-js/reports`.** The `in` filter accepts one value and treats it as a one-item list. Lists behave as before, including the refusal of an empty list and of more than 1 000 values.
5. **`@factoria-js/console`.** `defineBackfill` gets a standard `--keep-going` flag: with `--apply`, a chunk whose `apply` throws is rolled back and listed, and the run continues; the exit code is 1 when any chunk failed. `apply` may also return `{ changed }`. Without the flag a backfill behaves as before.
6. **Left for later records.** Plugins built from the validated env (`FactoriaConfig.plugins` as a function), metadata on `Env` rules, `stage` and `meta` on tracked export runs (a schema change), `oidcGuard({ onRefuse })` and an `auth:user` command: each changes a type that many apps read, a stored schema, or the sign-in path, and needs its own design.

## Consequences

- Positive: these gaps no longer need code in each application.
- Positive: every change is additive; existing apps compile and behave the same.
- Negative: a request that sends one value for an `in` filter, refused today with `FCT_E042`, is accepted after this change.
- Negative: an `errorFormat` that returns a body of another shape changes what clients receive. That is its purpose, and it is opt-in.
- Neutral: `pull` is optional, so code that must work with any session checks for it before calling it.
