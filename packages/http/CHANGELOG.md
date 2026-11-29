# @factoria-js/http

## 1.0.2

### Patch Changes

- Answer 415 `FCT_E048` instead of 500 `FCT_E049` when a handler reads `ctx.request.formData()` on a body that is not form-encoded. `Request.formData()` throws a bare `TypeError` for a JSON body, which the kernel could only report as an unknown error, so the starter kit's `POST /posts` answered 500 to an API client sending JSON. The kernel now wraps `formData()` behind the same `FCT_E048` that `parseBody` already uses, and still caps the read at the body limit.
- @factoria-js/testing@1.0.2
  - @factoria-js/core@1.0.2

## 1.0.1

### Patch Changes

- @factoria-js/core@1.0.1
  - @factoria-js/testing@1.0.1

## 1.0.0

### Major Changes

- First release as part of Factoria 1.0.0. Factoria HTTP: kernel, router, controllers, middleware, Problem Details, security headers, node driver.
