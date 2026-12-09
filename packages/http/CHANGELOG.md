# @factoria-js/http

## 1.3.0

### Minor Changes

- 19cb233: A thrown `FactoriaError` can now declare response headers in `meta.headers`, and they are set on the error answer, both for the default Problem Details and for a body returned by `errorFormat`. A header that a Response from `errorFormat` already sets is kept as it is. `content-type`, `content-length`, `set-cookie`, `transfer-encoding` and `connection` are never taken from `meta.headers`. The maintenance 503 (`FCT_E146`) now sends `Retry-After` when the maintenance state sets `retry`. The existing `allow` header on `FCT_E041` is unchanged.

### Patch Changes

- 19cb233: Route `idempotent:` now runs after the route's middleware, around the handler only. Before, the stored response was replayed before auth middleware ran, so a repeated `Idempotency-Key` could return a 201 to a caller that the middleware would have rejected with a 401. Now middleware always runs first, `scope(ctx)` sees the authenticated state, and a 4xx returned by middleware is never stored. Public API is unchanged; apps that set `scope` should key it on the authenticated principal, as the docs now recommend.
- @factoria-js/testing@1.3.0
  - @factoria-js/core@1.3.0
  - @factoria-js/support@1.3.0

## 1.2.0

### Patch Changes

- Updated dependencies
  - @factoria-js/core@1.2.0
  - @factoria-js/testing@1.2.0
  - @factoria-js/support@1.2.0

## 1.1.0

### Patch Changes

- Add the eight packages that complete the framework set, and close three security gaps.
  
  **New packages**, each dependency-free or peer-only and covered by its own tests:
  
  - `@factoria-js/support` — the shared helper toolkit: `./async`, `./crypto`, `./data`, `./fs`, `./json`, `./net`,
    `./process`, `./semver`, `./stream`, `./string` and `./url`, plus HTML and XML escaping, cookie reading, media type,
    snake case, route prefixes and abort reasons.
  - `@factoria-js/qrcode` — QR Model 2 (versions 1–40, eight masks, Reed–Solomon) and Code 128 as SVG.
  - `@factoria-js/geoip` — a pure-TypeScript MaxMind DB reader with a route middleware; every read is bounds-checked, a
    pointer to a pointer is refused and a pointer chain stops after 16 hops.
  - `@factoria-js/pdf` — HTML or an allow-listed URL to PDF over headless Chrome's `--remote-debugging-pipe`, with no
    shell, no dependency, the network blocked by default and a mandatory allow-list for a URL source.
  - `@factoria-js/media` — file collections on models with `accept`/`maxSize` checks, conversions, ordering and URLs;
    the storage key is built by the package, never from the client's name.
  - `@factoria-js/ai` — one client for OpenAI, Anthropic and Gemini text, tool calls and embeddings, plus a fake; an
    upstream error never carries the response body, the prompt or the key.
  - `@factoria-js/telemetry` — OTLP/HTTP spans and Prometheus metrics from the framework tracing channels, with the
    metrics route protected by a constant-time token comparison.
  - `@factoria-js/turbine` — cluster workers with recycling, zero-downtime rolling reload, crash-loop protection, a
    `concurrently()` worker-thread pool and the `turbine:*` commands.
  
  **Fixes:**
  
  - `@factoria-js/http-client` — the SSRF classifier now refuses `::ffff:0:a.b.c.d` (IPv4-translated) and the local-use
    NAT64 prefix `64:ff9b:1::/48`, and treats `2001:db8::/32` as non-public. Both were reachable bypasses.
  - `@factoria-js/http` — `staticFile` resolves a symbolic link before reading and refuses one whose real location is
    outside the root, so a link planted in an upload directory can no longer serve a file beside it.
  - `@factoria-js/core` — registers error codes `FCT_E144`–`FCT_E154` for the new packages.
- Updated dependencies
  - @factoria-js/core@1.1.0
  - @factoria-js/testing@1.1.0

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
