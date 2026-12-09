<div align="center">

# Factoria

A TypeScript backend framework for Node.js 26 — a fixed project structure, a generator CLI, and the features a real service needs, typed end to end.

![npm version](https://img.shields.io/npm/v/@factoria-js/core?label=%40factoria-js%2Fcore)
![license](https://img.shields.io/badge/license-MIT-blue)
![node](https://img.shields.io/badge/node-%3E%3D26.14-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)
![CI](https://github.com/andikamc/factoria/actions/workflows/ci.yml/badge.svg)

[Docs](docs/guide/getting-started.md) · [Quick start](#quick-start) · [Packages](#packages) · [Contributing](CONTRIBUTING.md)

</div>

## Overview

Factoria gives a Node.js backend the shape a mature framework gives a long-lived application: one fixed project structure, a generator CLI that works, and the subsystems a real service needs — HTTP, database, ORM, auth, sessions, queue, cache, mail, search, storage — instead of a router and a promise. Everything is typed end to end, and every subsystem sits behind a driver contract that a conformance suite verifies, so replacing a driver is a supported operation rather than a fork.

It runs TypeScript directly on Node in development: `fct serve --watch` has no build step, and `fct build` emits `dist/` when you deploy. It also ships the primitives an AI inference gateway is built from — idle-aware streaming timeouts, a bootstrap SSE buffer for failover, per-request proxies, Redis/Valkey stores and a single-flight coalescer.

## Why Factoria

- **A fixed structure, not a blank file.** `fct new` produces a project with routing, migrations, tests, configuration and a dev server already wired together, so a new service looks like the last one.
- **TypeScript with no build step in development.** Node 26 runs the source directly; the code uses erasable syntax only. `fct build` produces `dist/` for production and `fct build --docker` adds a multi-stage, non-root Dockerfile.
- **Drivers are a contract.** Each subsystem — HTTP, database, search, view, cache — is defined by an interface, and a conformance suite runs against every implementation. Fastify, Hono, PostgreSQL, MySQL, SQLite, Meilisearch and the rest are interchangeable behind it.
- **Explicit, not magic.** Dependency injection uses `inject()` tokens, and request context lives in `AsyncLocalStorage` — no decorators, no request-scoped containers, no `eval` or `new Function` anywhere in the framework.
- **Node built-ins first.** Most packages have no third-party runtime dependency, so an installation is small and an audit is short.
- **Errors you can look up.** Failures are RFC 9457 Problem Details with stable codes from `FCT_E001` to `FCT_E999`, and `fct explain FCT_E042` prints the explanation offline.

## Quick start

```bash
npm i -g pnpm@12                        # Node 26 no longer bundles Corepack
# GitHub Packages needs a token even for a public package: add it once to your own ~/.npmrc
echo "//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}" >> ~/.npmrc   # a GitHub token with read:packages
npx @factoria-js/console new my-app     # web starter: pages + a reference feature; add --api for JSON only
cd my-app && cp .env.example .env
pnpm install && pnpm fct migrate && pnpm test && pnpm dev
```

Once the project is running, the CLI covers the rest of the day:

| Command | What it does |
|---|---|
| `fct serve --watch` | Development server, restarted on file changes, no build step |
| `fct route:list` | Every registered route, its method, path and middleware |
| `fct check --deploy` | Pre-deployment checks on configuration and environment |
| `fct build --docker` | Builds `dist/` and writes a multi-stage, non-root Dockerfile |
| `fct docs "<query>"` | Searches the documentation offline |
| `fct docs:mcp` | Serves the documentation to an AI agent over MCP |
| `fct agents:install` | Installs the agent instructions for this project |

## A first route

The smallest app is two files. `factoria.config.ts` names the app and registers the HTTP plugin; `app/routes.ts` declares the routes.

**`factoria.config.ts`**

<!-- no-test -->
```ts
import { defineConfig } from '@factoria-js/core'
import { http } from '@factoria-js/http'

export default defineConfig({
  name: 'my-app',
  plugins: [http({ port: Number(process.env.PORT ?? 3000), routes: [() => import('./app/routes.ts')] })],
})
```

**`app/routes.ts`**

<!-- no-test -->
```ts
import { defineRoutes } from '@factoria-js/http'
import { schema } from '@factoria-js/validator'

export default defineRoutes((router) => {
  router.get('/ping', () => 'pong')
  router.post('/notes', { body: schema.object({ title: schema.string().min(1) }) }, (ctx) => ctx.response.created(ctx.body, '/notes/1'))
})
```

A route schema is not a decoration: the validator checks the request before the handler runs, the handler receives a typed `ctx.body`, and a rejected body becomes an RFC 9457 Problem Detail with an error code. `ctx.response.created()` returns `201` with a `Location` header.

## Packages

All 69 packages are published under the `@factoria-js` scope on GitHub Packages. GitHub Packages asks for a token even for a public package, so an install needs a GitHub token with `read:packages` ([ADR 0026](docs/adr/0026-github-packages-as-the-only-registry.md)). Every package shares one version. Each name below links to that package's reference.

### Core

| Package | What it provides |
|---|---|
| [`core`](packages/core/README.md) | Container, `inject()`, providers, plugins, hooks, lifecycle, config, env, logger, errors, hashing and encryption |
| [`validator`](packages/validator/README.md) | Typed schemas implementing Standard Schema v1 |
| [`console`](packages/console/README.md) | The `fct` CLI, `defineCommand`, inspection commands and `fct check` |
| [`testing`](packages/testing/README.md) | `createTestApp`, an in-process HTTP client, fake time, event fakes and hook recording |
| [`compiler`](packages/compiler/README.md) | AOT build of an app and its `.tpl.html` views to plain JavaScript; what `fct build` calls |
| [`support`](packages/support/README.md) | The shared dependency-free toolkit: `async`, `crypto`, `data`, `fs`, `json`, `net`, `process`, `semver`, `stream`, `string` and `url`, plus HTML escaping, cookie reading and the SSRF address check |
| [`collect`](packages/collect/README.md) | Pure array and iterable helpers: `chunkBy`, `eachCons`, `keyBy`, `paginate`, `sectionBy` |
| [`dto`](packages/dto/README.md) | Validated, mapped, hidden-field-aware data objects that are also route schemas |
| [`env-crypt`](packages/env-crypt/README.md) | `fct env:encrypt` and `fct env:decrypt` for deployment secrets |
| [`i18n`](packages/i18n/README.md) | `Intl` formatting, locale negotiation and MessageFormat 2 translations |

### HTTP and APIs

| Package | What it provides |
|---|---|
| [`http`](packages/http/README.md) | Kernel, router, controllers, middleware, Problem Details, security headers, the Node driver, SSE and WebSocket |
| [`fastify`](packages/fastify/README.md) | HTTP driver on Fastify: Fastify owns the server lifecycle, the Factoria kernel owns every request |
| [`hono`](packages/hono/README.md) | The same driver contract on Hono, through `@hono/node-server` |
| [`http-client`](packages/http-client/README.md) | Outgoing HTTP with retries, timeouts, a concurrency pool, fakes and SSRF protection |
| [`openapi`](packages/openapi/README.md) | An OpenAPI 3.1 document from route schemas, a development-only `/docs`, a typed client generator and a breaking-change check |
| [`graphql`](packages/graphql/README.md) | Depth, count and cost limits, per-object rate limits, batching control, introspection off outside local |
| [`grpc`](packages/grpc/README.md) | gRPC, gRPC-Web and the Connect protocol from one service definition |
| [`webhooks`](packages/webhooks/README.md) | Verified incoming deliveries and signed outgoing events |
| [`security`](packages/security/README.md) | CSRF guard on Fetch Metadata and tokens, CORS, rate limiting |
| [`health`](packages/health/README.md) | Liveness and readiness endpoints with pluggable checks and shutdown-aware readiness |
| [`ignition`](packages/ignition/README.md) | The development error page, with source, request and environment detail |
| [`sentry`](packages/sentry/README.md) | Reports server faults with route, request id and path — never query strings, headers or bodies |
| [`telemetry`](packages/telemetry/README.md) | OpenTelemetry spans over OTLP/HTTP and Prometheus metrics from the framework's tracing channels |

### Data

| Package | What it provides |
|---|---|
| [`database`](packages/database/README.md) | Connection manager, query builder, schema builder, migrations, seeders; PostgreSQL, MySQL/MariaDB and SQLite drivers |
| [`orm`](packages/orm/README.md) | Schema-first models, relations, eager loading, mass-assignment and lazy-loading guards, factories, schema diff |
| [`tenancy`](packages/tenancy/README.md) | Tenant resolution, tenant-scoped queries, prefixed cache keys, per-tenant databases and PostgreSQL row level security |
| [`taggable`](packages/taggable/README.md) | Polymorphic, typed, slugged tags with optional translated names |
| [`search`](packages/search/README.md) | Searchable ORM models with a built-in database driver and an outbox for index updates |
| [`libsql`](packages/libsql/README.md) | libSQL and Turso driver: sqld over HTTP, SQLite dialect |
| [`mongodb`](packages/mongodb/README.md) | A typed document ODM with injection-safe queries and transactions |
| [`mssql`](packages/mssql/README.md) | Microsoft SQL Server driver |
| [`oracle`](packages/oracle/README.md) | Oracle Database driver in thin mode |
| [`meilisearch`](packages/meilisearch/README.md) | Meilisearch search driver over REST, no runtime dependency |
| [`opensearch`](packages/opensearch/README.md) | OpenSearch search driver over REST, no runtime dependency |
| [`typesense`](packages/typesense/README.md) | Typesense search driver over REST, no runtime dependency |
| [`geoip`](packages/geoip/README.md) | A pure-TypeScript MaxMind DB reader for country and city lookups, with a route middleware |

### Auth and access

| Package | What it provides |
|---|---|
| [`auth`](packages/auth/README.md) | Session and API-token guards, OIDC sign-in with authorization code and PKCE, policies |
| [`access`](packages/access/README.md) | Database-backed roles and permissions with guards, route middleware and `ctx.auth.can` |
| [`session`](packages/session/README.md) | Server-side session store, secure cookies, id regeneration, flash data |
| [`activity-log`](packages/activity-log/README.md) | An explicit, human-readable log of business events with causer, subject and properties |
| [`form-trap`](packages/form-trap/README.md) | Honeypot field and minimum fill time against form spam bots |

### Async and realtime

| Package | What it provides |
|---|---|
| [`cache`](packages/cache/README.md) | Memory, database and failover stores, cross-process locks |
| [`page-cache`](packages/page-cache/README.md) | Full-response caching for GET and HEAD routes, per user, with tag invalidation |
| [`queue`](packages/queue/README.md) | Jobs, retries, a database driver using SKIP LOCKED, a transactional outbox and workers |
| [`scheduler`](packages/scheduler/README.md) | Cron tasks, overlap protection and one-server locks |
| [`broadcast`](packages/broadcast/README.md) | Relays SSE and WebSocket messages between instances through a database driver |
| [`flags`](packages/flags/README.md) | OpenFeature-compatible feature flag evaluation with a database provider |

### Features

| Package | What it provides |
|---|---|
| [`mail`](packages/mail/README.md) | Mailables, SMTP over `node:net` and `node:tls`, log and fake transports |
| [`notifications`](packages/notifications/README.md) | Mail and database channels, optional queueing, a channel registry |
| [`storage`](packages/storage/README.md) | Local and S3 (SigV4) disks with safe uploads |
| [`payment`](packages/payment/README.md) | One driver per gateway: Midtrans and Xendit |
| [`spreadsheet`](packages/spreadsheet/README.md) | Streaming XLSX writer and reader with flat memory use |
| [`reports`](packages/reports/README.md) | Tracked exports, staged imports with resume and rollback, a filter DSL and the datatable protocol |
| [`admin`](packages/admin/README.md) | Server-rendered list, show, create, edit and delete screens for ORM models, policy-checked and audited |
| [`sitemap`](packages/sitemap/README.md) | Sitemap XML from your data, sitemap index and splitting, robots.txt helpers |
| [`image-optimizer`](packages/image-optimizer/README.md) | Shrinks JPEG, PNG, GIF, WebP and SVG with the optimizer binaries installed on the machine, without a shell |
| [`inspector`](packages/inspector/README.md) | Records requests, queries, jobs, mail and exceptions in development, behind a gate elsewhere |
| [`mcp`](packages/mcp/README.md) | An MCP server over stdio exposing app info, routes, schema, config and the last error |
| [`media`](packages/media/README.md) | Files attached to models in named collections, with conversions, ordering and URLs |
| [`ai`](packages/ai/README.md) | One interface over OpenAI, Anthropic and Gemini: text, streaming, tool calls, an agent loop and embeddings, every call through an injected fetch, with a fake client for tests |
| [`pdf`](packages/pdf/README.md) | HTML or an allow-listed URL to PDF through headless Chrome, with no shell and the network blocked by default |
| [`qrcode`](packages/qrcode/README.md) | QR Model 2 and Code 128 barcodes as SVG, with no dependency |
| [`turbine`](packages/turbine/README.md) | Cluster workers with recycling, zero-downtime rolling reload and crash-loop protection |

### Views

| Package | What it provides |
|---|---|
| [`view`](packages/view/README.md) | The `ViewEngine` contract, the engine registry and `ctx.view` |
| [`template`](packages/template/README.md) | `.tpl.html` templates compiled to ES modules, no eval |
| [`lsp`](packages/lsp/README.md) | Template language server: completion, hover, diagnostics and go-to-file |
| [`vite`](packages/vite/README.md) | `@vite` tags, manifest reader and hashed asset serving |
| [`inertia`](packages/inertia/README.md) | Inertia protocol v2: `ctx.inertia`, partial reloads, shared props, SSR hook |
| [`vue`](packages/vue/README.md) | Server-side rendering of Vue components with the state needed for hydration |

## Built for AI gateways

An inference gateway has requirements ordinary web frameworks do not: streams that outlive a fixed timeout, a 200 that can still be taken back, and a proxy per request. Those primitives ship in the framework:

- **`singleFlight(key, fn, { signal })`** in `core` collapses concurrent identical calls into one upstream request and shares the result.
- **`timeoutMode: 'idle' | 'total'`** in `http`, set per server, group or route, so a long stream stays alive while chunks flow and still gives up on a stalled upstream.
- **`createBootstrapSseBuffer({ maxFrames, maxBytes })`** in `http` holds the handshake frames of an SSE response before the `200` is committed, so a provider that fails at the first frame can be replaced by the next one.
- **`proxyUrl` with `http`, `https`, `socks5` and `socks5h`, plus `noProxy` and per-proxy pools** in `http-client`, so traffic can be pinned per provider or per tenant.
- **`redisStore()` and `valkeyStore()`** in `cache`, with `@factoria-js/broadcast/redis` for pub/sub, so gateway instances share locks, counters and streams.

Development-time support for agents is part of the same idea: `fct docs:mcp` serves the documentation over MCP, the `mcp` package exposes app information to an agent, and `llms.txt` plus `llms/` carry an offline index.

## Quality and conformance

The gates below run in CI: the static checks, the typecheck budget and the unit tests on every push and pull request, and the suites that need real database, search and WebSocket servers in Docker every night and before each release. They are the reason a driver can be replaced without reading its source, and the reason a documented example cannot drift from the code.

| Gate | What it proves |
|---|---|
| HTTP driver conformance | One 29-case suite runs against the Node, Fastify and Hono drivers; all three behave identically at the edge |
| WebSocket conformance | An RFC 6455 server checked with the Autobahn TestSuite: 301 cases. permessage-deflate rows 12.* and 13.* are excluded because compression is not implemented |
| Database conformance | One suite over SQLite, PostgreSQL and MySQL/MariaDB, plus the MSSQL, Oracle, libSQL and MongoDB drivers |
| Search conformance | One suite over SQLite FTS5, PostgreSQL, MySQL, Meilisearch, OpenSearch and Typesense |
| Typecheck budget | A generated 200-route app must typecheck in ≤ 10 s and ≤ 2.5M instantiations; currently ~0.2 s and ~203k |
| Line coverage | ≥ 85% for `core`, `http`, `database`, `orm` and `spreadsheet` |
| Licence check | No copyleft dependency enters the tree |
| Dependency allow-list | Runtime dependencies are approved one by one |
| Documentation examples | TypeScript blocks in package references and guides are type-checked against the real exports |
| Test suite | About 4,000 tests across packages and repository scripts |

## Security

Security is implemented in the request path rather than left to each application:

- Raw path traversal and encoded separators are rejected with `400` before routing.
- Body limits are enforced on streaming and chunked bodies, which fail with `413` and `FCT_E043` instead of exhausting memory.
- Internal headers (`x-factoria-*`, `x-middleware-subrequest`) are stripped on ingress and on WebSocket upgrade, so they cannot be forged from outside.
- Redirects are safe by default, and responses carry CSP, `X-Frame-Options`, `Referrer-Policy` and, over TLS, HSTS.
- `redact()` removes secrets from logs at any depth.
- The HTTP client and the database connection registry reject SSRF and DNS rebinding.
- API tokens are hashed with SHA-256 and compared in constant time.
- Impersonation fails closed, and multi-tenancy fails closed, with PostgreSQL row level security underneath.

## Requirements

- **Node.js 26 LTS, `>= 26.14.0`.** There are no polyfills or compatibility paths for older versions.
- **pnpm 12** for a project generated by `fct new`. Node 26 no longer bundles Corepack, so install it yourself: `npm i -g pnpm@12`.

The repository itself is a pnpm workspace and pins the runtime in `.node-version`.

## Documentation

- **[Getting started](docs/guide/getting-started.md)** — install, configure and run a project.
- **[Tutorial: your first app](docs/tutorial/first-app.md)** — build one application end to end.
- **[How-to guides](docs/how-to/ai-agents.md)** — [AI agents](docs/how-to/ai-agents.md), [API tokens](docs/how-to/api-tokens.md), [database engine](docs/how-to/database-engine.md), [deploy with Docker](docs/how-to/deploy-docker.md), [install and update](docs/how-to/install-and-update.md), [OIDC sign-in](docs/how-to/oidc-sign-in.md), [release](docs/how-to/release.md), [secure a browser app](docs/how-to/secure-browser-app.md).
- **[Design](docs/design/README.md)** — how the framework is built, one file per subsystem.
- **[Architecture decisions](docs/adr/README.md)** — every decision with its context and consequences.
- **Package references** — each package's `README.md` under [`packages/`](packages/).
- **Offline index** — [`llms.txt`](llms.txt) and `llms/`, for AI agents and `fct docs`.

## Versioning and support

Factoria follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). All packages share one version, released together by Changesets as a single fixed group, so "Factoria 1.0" names one exact set of packages ([ADR 0017](docs/adr/0017-lockstep-package-versions.md), [release guide](docs/how-to/release.md)).

The support window the project targets is 18 months of bug fixes and 2 years of security fixes per major version. Changes are recorded in [`CHANGELOG.md`](CHANGELOG.md).

## Contributing

Contributions are welcome. [`CONTRIBUTING.md`](CONTRIBUTING.md) covers the workflow, commit and documentation style, and the checks a pull request has to pass; the [code of conduct](CODE_OF_CONDUCT.md) applies to every interaction.

The repository is a pnpm workspace: `packages/` holds one directory per package, `docs/` holds the tutorial, guides, design notes and ADRs, `examples/web` and `examples/api` are exactly what `fct new` generates (kept in sync by a test), and `scripts/` holds the CI checks.

## Security reporting

Do not open a public issue for a vulnerability. [`SECURITY.md`](SECURITY.md) lists the supported versions and the private channel to report through.

## License

[MIT](LICENSE) © 2026 Andika Muhammad Cahya.
