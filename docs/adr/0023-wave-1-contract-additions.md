# 0023. Contract additions of the first app-needs wave (recorded after release)

- **Status:** Accepted (2026-11-25, approved by the maintainer)
- **Date:** 2026-11-25
- **Amends:** the locked contracts of `@factoria/core`, `@factoria/auth`, `@factoria/database`, `@factoria/http`, `@factoria/queue`, `@factoria/reports`, `@factoria/security`, `@factoria/storage` and `@factoria/testing` ([ADR 0006](0006-monorepo-tooling-and-locked-contracts.md)).

## Context

The first wave of generic features from the app-needs review changed nine `src/contracts.ts` files and was released on 2026-11-24, but no record was written, as ADR 0006 requires. This record documents those changes after the fact. Each is additive except three answers whose status changed; those are listed in the wave's changesets.

## Decision

1. **`@factoria/core`.** New error code `FCT_E142` (422, invalid pagination cursor). `FCT_E043` (413) also covers a multipart file over its size limit, and `FCT_E124` (400) no longer does. A thrown `ValidationError` maps to 422 `FCT_E042`.
2. **`@factoria/auth`.** `AuthContext.has(ability)` checks an exact grant; `*` does not satisfy it. `TokenGuardOptions.provider` is optional; without it the owner is `{ id }`.
3. **`@factoria/database`.** `QueryBuilder` gains `join`/`leftJoin` with several conditions, `upsert`, `insertOrIgnore`, `chunkById`, `min`, `max` and `sum`.
4. **`@factoria/http`.** `RouteOptions.meta` (frozen, read as `ctx.route.meta`); route groups take `timeout`, `bodyLimit` and `deprecated`, inherited by their routes.
5. **`@factoria/queue`.** `LoggedJobOptions<P>` is generic and takes `fields(payload, ctx)`; reserved keys are never overridden.
6. **`@factoria/reports`.** `DatatableRequest.search` may be a string, `columns[].data` may be null, and `order.column` may be a declared key. Export definitions take `visibility`.
7. **`@factoria/security`.** `attemptLimiter` with `AttemptStatus` (`blocked`, `remaining`, `retryAfterMs`); keys are hashed before they reach the cache.
8. **`@factoria/storage`.** `copy` and `move` take `{ visibility }`; `download` and `response` take `ResponseOptions` (`contentType`, `cacheControl`, `headers`); `PutOptions` gains `cacheControl`, stored on S3.
9. **`@factoria/testing`.** `TestClient.stream()`, `withCookies()` (a cookie jar with `cookies()` and `withHeaders()`), and `TestAppOptions.setup`.

## Consequences

- Positive: the record matches what shipped, so later records can amend it.
- Negative: three answers changed status in a minor release (cursor 500 → 422, oversized multipart file 400 → 413, thrown `ValidationError` 500 → 422). Clients that matched the old status had to adapt; the changesets say so.
- Neutral: the record was written after the release, not before; [ADR 0013](0013-solo-maintainer-with-ai-review.md) still asks for the record first.
