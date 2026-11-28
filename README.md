# Factoria

A **TypeScript** backend framework as complete as Laravel: a fixed project structure, a generator CLI, and common features built in. Everything is typed end to end, and every part can be swapped through a package. It also ships the primitives an AI inference gateway needs: idle-timeout streaming, a bootstrap SSE buffer for failover, per-request SOCKS5/HTTP proxies, Redis/Valkey stores and a single-flight coalescer.

> **Status:** 1.0.0. Every package shares one version. Packages are `@factoria-js/*` on npmjs (`pnpm add @factoria-js/core`, no token), mirrored to GitHub Packages, or linked from this workspace.
> - **How to use it:** [`docs/`](docs/README.md) (tutorial, how-to guides, package references).
> - **How it works:** [`docs/design/`](docs/design/README.md).
> - **Why:** [`docs/adr/`](docs/adr/README.md).

## At a glance

| Area | Built in | Through an optional package |
|---|---|---|
| HTTP server | `node:http` | Fastify, Hono |
| Database | PostgreSQL, MySQL/MariaDB, SQLite | SQL Server, Oracle, libSQL/Turso, MongoDB |
| View | — (API only) | Template engine (Blade-like), template + Inertia, Vue |
| Features | Container, plugin system, config, env, validator, ORM, `fct` CLI, SSE and WebSocket | Auth, session, security, multi-tenancy, cache, queue, scheduler, mail, notifications, storage, webhooks, payments (Midtrans, Xendit), broadcast, search, i18n, feature flags, OpenAPI, health, inspector, admin panel, MCP server for AI agents |
| Other APIs | — | GraphQL, gRPC |
| Search engines | `database` driver (FTS5, tsvector, FULLTEXT) | Meilisearch, Typesense, OpenSearch |

```bash
fct new my-app           # the web starter kit (pages + a reference feature); --api for JSON only
cd my-app
fct serve --watch        # dev server; restarts on file changes
fct migrate              # once @factoria-js/database is registered
fct build --docker       # dist/ plus a multi-stage, non-root Dockerfile
```

Optional packages are added by hand for now: install the package, then register its plugin in `factoria.config.ts`. `fct add` works for `http`, `validator` and `testing`; the other packages do not ship a recipe yet.

## Requirements

- **Node.js 26 LTS (≥ 26.13.0).** Older versions are not supported, and there are no polyfills or compatibility paths. The version is pinned in `.node-version`; `devEngines.runtime` in `package.json` makes `npm install` and `pnpm install` fail on older Node.
- **pnpm 12** (`packageManager` in `package.json`). Node 26 no longer bundles Corepack, so install pnpm yourself, e.g. `npm i -g pnpm@12`.

## Packages

| Group | Packages |
|---|---|
| Core | `core`, `validator`, `console` (`fct`), `testing` |
| HTTP | `http` (node driver, SSE, WebSocket), `fastify`, `hono`, `http-client`, `openapi`, `graphql`, `grpc` |
| Data | `database`, `orm`, `search`, `mssql`, `oracle`, `libsql`, `mongodb`, `meilisearch`, `typesense`, `opensearch` |
| Security | `security`, `session`, `auth`, `tenancy` |
| Features | `cache`, `queue`, `scheduler`, `mail`, `notifications`, `storage`, `webhooks`, `payment`, `broadcast`, `i18n`, `flags`, `env-crypt`, `health`, `inspector`, `admin`, `mcp` |
| Views | `view`, `template`, `vite`, `inertia`, `vue`, `lsp` |

- Architecture, one file per section: [`docs/design/`](docs/design/README.md).
- Decisions already made, with context and consequences: [`docs/adr/`](docs/adr/README.md).

## Current repository layout

```text
.
├── README.md
├── CHANGELOG.md       # project history (Keep a Changelog)
├── CONTRIBUTING.md    # workflow, commit and documentation style
├── SECURITY.md        # supported versions, vulnerability reporting
├── LICENSE            # MIT
├── package.json       # root workspace (private); engines node >=26.13.0
├── pnpm-workspace.yaml
├── .changeset/        # release notes and versioning (one fixed version for all packages)
├── .github/           # GitHub Actions (CI, release, publish), code owners, pull request template
├── llms.txt, llms/    # offline docs index for AI agents (pnpm build:llms)
├── .env.example       # optional switches for the framework's own test suites
├── examples/web/      # the project `fct new` generates (the default web kit; kept in sync by a test)
├── examples/api/      # the project `fct new --api` generates (kept in sync by a test)
├── packages/          # one directory per @factoria-js/* package
├── scripts/           # CI checks: licences, coverage, budgets, doc examples
└── docs/
    ├── design/        # architecture design, one file per section (start at README.md)
    ├── adr/           # architecture decision records
    ├── tutorial/      # learn by building one app
    ├── how-to/        # task guides
    └── guide/         # getting started
```

## Versioning

The project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Every package under `packages/` shares one version, managed by Changesets as one fixed group: "Factoria 1.0" names one exact set of packages, and one release publishes them all to npmjs and the GitHub Packages mirror ([ADR 0017](docs/adr/0017-lockstep-package-versions.md)) ([release guide](docs/how-to/release.md)). See [`CHANGELOG.md`](CHANGELOG.md) and the compatibility promise in [`docs/design/15-releases-and-compatibility.md`](docs/design/15-releases-and-compatibility.md).

## Contributing and security

- How to contribute: [`CONTRIBUTING.md`](CONTRIBUTING.md).
- How to report a vulnerability: [`SECURITY.md`](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Andika Muhammad Cahya.
