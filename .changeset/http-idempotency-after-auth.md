---
"@factoria-js/http": patch
---

Route `idempotent:` now runs after the route's middleware, around the handler only. Before, the stored response was replayed before auth middleware ran, so a repeated `Idempotency-Key` could return a 201 to a caller that the middleware would have rejected with a 401. Now middleware always runs first, `scope(ctx)` sees the authenticated state, and a 4xx returned by middleware is never stored. Public API is unchanged; apps that set `scope` should key it on the authenticated principal, as the docs now recommend.
