# @factoria-js/security

## 1.3.0

### Patch Changes

- 19cb233: `rateLimit` now throws its 429 (`FCT_E092`) through the kernel error pipeline instead of returning a Problem Details response, so a route or group `errorFormat` renders it. `Retry-After` is still sent, and the default Problem Details body is unchanged for apps without an `errorFormat`.
- @factoria-js/core@1.3.0
  - @factoria-js/support@1.3.0

## 1.2.0

### Patch Changes

- Updated dependencies
  - @factoria-js/core@1.2.0
  - @factoria-js/support@1.2.0

## 1.1.0

### Patch Changes

- Updated dependencies
  - @factoria-js/core@1.1.0

## 1.0.2

### Patch Changes

- @factoria-js/core@1.0.2

## 1.0.1

### Patch Changes

- @factoria-js/core@1.0.1

## 1.0.0

### Major Changes

- First release as part of Factoria 1.0.0. Factoria security: CSRF guard (Fetch Metadata + tokens), CORS, rate limiting.
