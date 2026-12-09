---
"@factoria-js/security": patch
---

`rateLimit` now throws its 429 (`FCT_E092`) through the kernel error pipeline instead of returning a Problem Details response, so a route or group `errorFormat` renders it. `Retry-After` is still sent, and the default Problem Details body is unchanged for apps without an `errorFormat`.
