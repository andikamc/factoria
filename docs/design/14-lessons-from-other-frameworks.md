# 14. Lessons from other frameworks

Each decision below answers a real problem documented by another framework. Sources are linked so the decision can be reviewed.

## 14.1 Dependency injection

| Problem | Source | Factoria decision |
|---|---|---|
| NestJS depends on legacy decorators + `reflect-metadata` and has no plan to move to TC39 decorators | [nestjs/nest#11414](https://github.com/nestjs/nest/issues/11414), [#13600](https://github.com/nestjs/nest/issues/13600) | No decorators at all (Node 26 cannot run them without a build, [§14.6](14-lessons-from-other-frameworks.md#146-node-platform-and-web-standards)); dependencies through `inject()` ([§6](06-core.md)) |
| NestJS: circular dependencies need `forwardRef()`, instantiation order is undefined, barrel files cause cycles | [NestJS docs: circular dependency](https://raw.githubusercontent.com/nestjs/docs.nestjs.com/master/content/fundamentals/circular-dependency.md) | Cycles detected at boot with the full path; no `forwardRef()` |
| NestJS: request scope bubbles up the whole chain and hurts performance; its own docs recommend `AsyncLocalStorage` | [NestJS docs: injection scopes](https://raw.githubusercontent.com/nestjs/docs.nestjs.com/master/content/fundamentals/provider-scopes.md) | No request scope; request context through `AsyncLocalStorage` |
| .NET: *captive dependency* (a singleton holding a shorter-lived service) and leaking disposable transients; .NET offers `validateScopes` | [.NET DI guidelines](https://learn.microsoft.com/en-us/dotnet/core/extensions/dependency-injection/guidelines) | Graph validation at boot; automatic dispose in reverse order |
| Laravel Octane: static state and request/config injected into singletons leak between requests | [Laravel docs: Octane](https://laravel.com/docs/master/octane) | Dev mode warns when a request object is captured by a singleton |

## 14.2 Modules, startup, and tooling

| Problem | Source | Factoria decision |
|---|---|---|
| NestJS defaults to CommonJS and clashes with ESM-only packages (e.g. Prisma v7) | [nestjs/docs.nestjs.com#3350](https://github.com/nestjs/docs.nestjs.com/issues/3350); Juejin (Chinese): [nestjs使用ESM模块化](https://juejin.cn/post/7416529170438127667), whose author notes Nest has no plan to move to ESM | ESM only, Node 26 |
| NestJS startup is slow on mid-size projects (the author measured ~30 s), heavy for serverless; Guards/Interceptors/Pipes ignore the common middleware pattern; `AsyncLocalStorage` is hard to wire in | Zenn (Japanese): [NestJSが好きだけどきつかった](https://zenn.dev/9wick/articles/363b51112106d0) **(opinion)** | Controllers, commands, and drivers lazy-loaded through `() => import()`; one middleware concept; built-in `AsyncLocalStorage`; boot time tracked as a CI metric |
| Laravel: facades hide dependencies, so classes grow without anyone noticing | [Laravel docs: facades](https://laravel.com/docs/master/facades) | No facades; everything through `inject()` or `ctx` |
| Laravel: static analysis needs Larastan, which boots the container, and some parts remain "too magical" | [larastan/larastan](https://github.com/larastan/larastan) | Route, config, and binding types are generated; no free-form string access |
| Fastify: types are written separately from the JS code, plugins may ship without types; plugin decorators are locked per context and need `fastify-plugin` | [Fastify: TypeScript](https://fastify.dev/docs/latest/Reference/TypeScript/), [Fastify: Encapsulation](https://fastify.dev/docs/latest/Reference/Encapsulation/) | Written in TypeScript; plugins must ship types; explicit plugin scope ([§13](13-plugin-system.md)) |

## 14.3 Operations

| Problem / good practice | Source | Factoria decision |
|---|---|---|
| Django's *system check framework*: extensible checks with IDs (`myapp.E001`), run before `runserver`/`migrate`, a `--deploy` mode, and silencing | [Django: system checks](https://docs.djangoproject.com/en/stable/topics/checks/) | `fct check [--deploy]`: runs automatically before `serve` and `migrate`; plugins add checks through `extend.check`; stable IDs (`database.E001`); silenceable in config |
| Spring Boot Actuator: health, liveness/readiness, metrics, info; sensitive endpoints closed by default | [Spring Boot: actuator endpoints](https://docs.spring.io/spring-boot/reference/actuator/endpoints.html) | `@factoria-js/health`: built-in `/health/live` and `/health/ready`; plugins add checks through `extend.healthCheck`; other endpoints off by default |
| Phoenix: `:telemetry` events with a `start/stop/exception` span pattern across the framework | [Phoenix: Telemetry](https://hexdocs.pm/phoenix/telemetry.html) | Duration hooks use the same span pattern ([§13](13-plugin-system.md)) |
| Rails 8: database-backed Solid Queue/Cache/Cable (using `FOR UPDATE SKIP LOCKED`) remove the need for Redis in most apps | [Rails 8.0: No PaaS Required](https://rubyonrails.org/2024/11/7/rails-8-no-paas-required) | Built-in `database` driver for queue, cache, and broadcast; Redis is optional |
| Rails 8: the authentication generator produces code the application owns | Same source | `fct make:auth` generates controllers, models, and mailers into the app, not a black box |
| AdonisJS: the official queue is still experimental | [Wasp, Sep 2026](https://wasp.sh/resources/2026/09/09/laravel-for-javascript-2026) **(opinion, competitor)** | Queue is a core package from Phase 6, with a built-in `database` driver |

## 14.4 Data

| Problem | Source | Factoria decision |
|---|---|---|
| ActiveRecord invites N+1 queries; Laravel offers `preventLazyLoading` as an opt-in | [Laravel docs: Eloquent relationships](https://laravel.com/docs/master/eloquent-relationships#preventing-lazy-loading) | Lazy loading forbidden by default in dev and test ([§8](08-database.md)) |
| Ecto separates *filtering, casting, validation, constraints*; unlisted fields are ignored; DB constraint violations become field errors | [Ecto.Changeset](https://hexdocs.pm/ecto/Ecto.Changeset.html) | Explicit mass assignment; constraint errors mapped to validation errors ([§8](08-database.md)) |
| Django: sync middleware in an async stack runs in a separate thread at extra cost | [Django: async support](https://docs.djangoproject.com/en/stable/topics/async/) | Fully async at every layer; no wrapped sync APIs |

## 14.5 Security

| Problem | Source | Factoria decision |
|---|---|---|
| Next.js CVE-2025-29927 (CVSS 9.1): middleware authorization could be bypassed with the internal `x-middleware-subrequest` header | [GHSA-f82v-jwr5-mffw](https://github.com/advisories/GHSA-f82v-jwr5-mffw) | HttpKernel strips internal headers from external requests; authorization lives in route policies, not only in middleware |
| Express 5 removed regex route patterns because of ReDoS; promise support in middleware was only partial | [Express v5 release](https://expressjs.com/en/blog/2024-10-15-v5-release) | No free-form regex in route patterns; handlers, middleware, and hooks are always async |

## 14.6 Node platform and web standards

| Finding | Source | Factoria decision |
|---|---|---|
| Node 26 only strips types. Decorators, `enum`, `namespace` with runtime code, and parameter properties fail; TypeScript inside `node_modules` is refused; tsconfig `paths` is unsupported. **(tested)** decorators and `enum` fail, plain files run | [Node.js: TypeScript](https://nodejs.org/api/typescript.html) | No decorators or `enum`; `erasableSyntaxOnly`; packages published as JS + `.d.ts`; imports through `#app/*` subpaths ([§2](02-principles.md), [§11](11-application-structure.md), [§12](12-repository-structure.md)) |
| `TracingChannel` in `node:diagnostics_channel` is stable since v26.8, with `start/end/asyncStart/asyncEnd/error` events | [Node.js: Diagnostics Channel](https://nodejs.org/api/diagnostics_channel.html) | Basis of duration hooks ([§13](13-plugin-system.md)) |
| The permission model restricts files, network, child processes, and workers. SQLite extensions cannot load and symlinks can escape granted folders | [Node.js: Permissions](https://nodejs.org/api/permissions.html) | `fct start --permission` as an extra layer, not a replacement for OS isolation ([§10](10-cli.md)) |
| OpenTelemetry: server span name `{method} {http.route}`, never the raw path; 4xx on the server is not an error, 5xx is; cancellation is not an error | [OTel: HTTP spans](https://opentelemetry.io/docs/specs/semconv/http/http-spans/) | Factoria span conventions ([§7](07-http.md)) |
| `Deprecation` + `Link rel="deprecation"`; `Sunset` must not be earlier than `Deprecation` | [RFC 9745](https://www.rfc-editor.org/rfc/rfc9745.html) | `deprecated` route option ([§7](07-http.md)) |
| `Idempotency-Key` for POST/PATCH, inspired by Stripe and PayPal. Status: **Internet-Draft** -08 (Oct 2026), not an RFC | [draft-ietf-httpapi-idempotency-key-header](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/) | `idempotent` option marked `@experimental` ([§7](07-http.md)) |
| OWASP: security headers (HSTS, CSP, `nosniff`, `X-Frame-Options`), `X-XSS-Protection: 0`, remove `X-Powered-By`; avoid `eval` and `child_process.exec` | [OWASP Node.js Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Nodejs_Security_Cheat_Sheet.html) | `@factoria-js/security` defaults ([§7](07-http.md)); templates compiled without `eval` ([§9](09-view.md)) |
| Twelve-Factor: config in env, logs as streams, separate build/release/run, fast startup and graceful shutdown, admin tasks as one-off processes | [The Twelve-Factor App](https://12factor.net/) | JSON logs to stdout, `fct build` without baked config, admin tasks as `fct` commands ([§10](10-cli.md), [§11](11-application-structure.md)) |

## 14.7 Framework and tooling ecosystem

| Finding | Source | Factoria decision |
|---|---|---|
| Symfony: strict SemVer, deprecate before removing, `@internal` is not covered, `@experimental` lasts at most one minor, security fixes may break BC | [Symfony: Backward Compatibility Promise](https://symfony.com/doc/current/contributing/code/bc.html) | Compatibility promise ([§15](15-releases-and-compatibility.md)) |
| Symfony Flex: packages ship recipes that write config; private recipe repositories exist | [Symfony Flex](https://symfony.com/doc/current/setup/flex.html) | Recipe-based `fct add` ([§7](07-http.md)) |
| Egg.js: middleware cannot order itself and is wrong for non-request work and heavy initialization; plugins only declare dependencies and cannot enable other plugins; plugins can be limited per environment | Egg.js (Chinese): [插件](https://www.eggjs.org/zh-CN/basics/plugin) | Per-environment plugins, dependency rules, plugin-vs-middleware guide ([§13](13-plugin-system.md)) |
| AdonisJS v7: routes auto-named `controller.method`; `dotenv` replaced by `util.parseEnv`; AI-agent detection for condensed output | [AdonisJS v7](https://adonisjs.com/blog/v7) | Automatic route names ([§7](07-http.md)), env without dotenv ([§6](06-core.md)), condensed CLI output ([§10](10-cli.md)) |
| Hono RPC: typed client from routes; editors slow down as routes grow, so types should be computed at compile time | [Hono: RPC](https://hono.dev/docs/guides/rpc) | `fct generate:client` writes precomputed types ([§7](07-http.md)) |
| FastAPI: OpenAPI document and docs pages generated from types | [FastAPI: Features](https://fastapi.tiangolo.com/features/) | `@factoria-js/openapi` ([§7](07-http.md)) |
| Standard Schema and Standard JSON Schema: one validation interface across libraries, plus conversion to JSON Schema (`draft-2020-12`, `openapi-3.0`) | [Standard Schema](https://standardschema.dev/) | Validator accepts Zod/Valibot/ArkType schemas; OpenAPI built from their JSON Schema conversion ([§5](05-package-map.md), [§7](07-http.md)) |
| Laravel Telescope: dev dashboard for requests, queries, jobs, mail, exceptions; 24-hour default pruning; access outside `local` through a gate | [Laravel Telescope](https://laravel.com/docs/master/telescope) | `@factoria-js/inspector`, `fct inspector:prune` ([§5](05-package-map.md), [§10](10-cli.md)) |
| Laravel: a major release every year, bug fixes for 18 months, security fixes for 2 years | [Laravel: Release Notes](https://laravel.com/docs/master/releases) | Version support policy ([§15](15-releases-and-compatibility.md)) |
| Testcontainers: tests against real databases in containers, no mocks | [Testcontainers for Node.js](https://testcontainers.com/guides/getting-started-with-testcontainers-for-nodejs/) | `@factoria-js/testing` and conformance suites ([§5](05-package-map.md), [§12](12-repository-structure.md)) |
| npm trusted publishing: publish from CI through OIDC, no long-lived npm tokens | [npm: Trusted publishing](https://docs.npmjs.com/trusted-publishers) | Package publishing ([§15](15-releases-and-compatibility.md)) |
| pnpm: dependency build scripts blocked unless allowed, transitive git/tarball dependencies blocked, `minimumReleaseAge`, `trustPolicy: no-downgrade`, committed lockfile | [pnpm: Mitigating supply chain attacks](https://pnpm.io/supply-chain-security) | `pnpm-workspace.yaml` for the repo and the app template ([§15](15-releases-and-compatibility.md)) |
| Diátaxis: documentation split into tutorials, how-to guides, reference, and explanation | [Diátaxis](https://diataxis.fr/) | Documentation site structure ([§16](16-documentation.md)) |
