---
"@factoria-js/http": minor
---

A thrown `FactoriaError` can now declare response headers in `meta.headers`, and they are set on the error answer, both for the default Problem Details and for a body returned by `errorFormat`. A header that a Response from `errorFormat` already sets is kept as it is. `content-type`, `content-length`, `set-cookie`, `transfer-encoding` and `connection` are never taken from `meta.headers`. The maintenance 503 (`FCT_E146`) now sends `Retry-After` when the maintenance state sets `retry`. The existing `allow` header on `FCT_E041` is unchanged.
