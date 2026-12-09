# @factoria-js/core

## 1.3.0

### Patch Changes

- @factoria-js/support@1.3.0

## 1.2.0

### Minor Changes

- Bring the framework in line with its upstream, so code written for either runs on both.
  
  **Breaking for the eight packages added in 1.1.0** (they were never published): `ai`, `geoip`, `media`, `pdf`,
  `qrcode`, `support`, `telemetry` and `turbine` are replaced by the upstream implementations, whose public API differs.
  For example `ai` now exposes `createAi()` with the `openai()`, `anthropic()` and `gemini()` providers, `tool()`, streaming
  and an agent loop; `turbine` adds `tick()` and `turbineStore()`; `support` gains `./fs/promises` and new helpers in each
  subpath. Error codes `FCT_E144`–`FCT_E154` now carry the upstream meanings, and `FCT_E155`–`FCT_E172` are added.
  
  **New package:** `@factoria-js/compiler`, the AOT build that `fct build` now calls: it compiles the app and its
  `.tpl.html` views, checks every relative import, and writes a build manifest that `template` reads in production
  (ADR 0031).
  
  **Every package now imports the filesystem through `@factoria-js/support/fs`**, checked by `scripts/fs-guard.ts`, and
  shared helpers come from `support`, checked by `scripts/support-guard.ts` (ADR 0029).
  
  **Additions across the existing packages** (ADR 0027, ADR 0028), among them: TOTP, recovery codes, passkeys and magic
  links in `auth`; field encryption with blind indexes, `queryFromRequest()`, slugs and optimistic locking in `orm`;
  backups and read-replica failover in `database`; resumable uploads over tus in `storage`; breach checks, Turnstile and
  CORS domain suffixes in `security`; web push and messaging channels in `notifications`; a circuit breaker and
  `traceparent` propagation in `http-client`; maintenance mode, API versioning, CSP nonces and `allowedHosts` in `http`;
  presence channels in `broadcast`; job sandboxes, signals and priorities in `queue`; cache tags and
  stale-while-revalidate in `cache`; template fragments and precompiled views; split files in `reports`.
  
  **Security fixes:** the client address behind a proxy is taken from the right; SMTP auth refuses NUL and CRLF and login
  timing is evened out; webhooks and payment refuse empty secrets and GitHub replay protection keys on the signed body;
  passkey challenges are bound; the ignition and inspector pages answer only loopback Host names; `reencrypt()` uses
  dialect placeholders; oversized images are refused before decoding; unquoted template attributes are quoted; the HTTP
  client strips API keys on a cross-origin redirect and caps untrusted response bodies; MySQL DDL escapes backslashes.
  
  **Node.js ≥ 26.14.0 is required** (the 26.13.1 security fixes). `pg`, `mysql2`, `fastify` and `@sentry/node` are now
  dependencies of their packages instead of peers (ADR 0027).
  
  Factoria's own additions are kept: `singleFlight()`, `timeoutMode: 'idle'`, `createBootstrapSseBuffer()`, the
  `formData()` 415 guard, `proxyUrl`/`noProxy`, `redisStore()`/`valkeyStore()` and `broadcast/redis`.

### Patch Changes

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

## 1.0.2

No changes in this release.

## 1.0.1

No changes in this release.

## 1.0.0

### Major Changes

- First release as part of Factoria 1.0.0. Factoria core: container, inject(), providers, plugins, hooks, lifecycle, config, env, logger, errors, hashing and encryption.
