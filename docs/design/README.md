# factoria design

> **Status:** implemented; these files describe the design the packages follow.
> **Authority:** these files are the source of truth for architecture. Change them first, then implement. Record significant decisions as ADRs in [`../adr/`](../adr/README.md).

## How to read this document

| Marker | Meaning |
|---|---|
| **(tested)** | Verified by running it on Node.js 26.13.0 |
| **(proposal)** | Our own number or detail, not taken from a cited source |
| **(opinion)** | The cited source is a blog post or competitor, not official documentation |
| `§N` | Cross-reference to section N (one file per section, listed below) |

Each section lives in its own file, so read only the sections you need.

## Key decisions at a glance

- Node.js 26 LTS (≥ 26.14.0), ESM only, no backward compatibility ([ADR 0001](../adr/0001-node-26-lts-only.md)).
- No decorators and no `enum`: application `.ts` files run directly on Node without a build step ([§2](02-principles.md), [§14.6](14-lessons-from-other-frameworks.md#146-node-platform-and-web-standards), [ADR 0002](../adr/0002-no-decorators.md)).
- Dependency injection through `inject()`; singletons by default; per-request data lives in `AsyncLocalStorage`, not in request-scoped services ([§6](06-core.md), [ADR 0003](../adr/0003-no-request-scope.md)).
- Every subsystem (HTTP server, database, view, cache, queue, mail, storage, search) sits behind a driver contract, verified by a conformance suite ([§2](02-principles.md)).
- Official features are plugins built on the same public plugin API as third-party plugins ([§13](13-plugin-system.md)).
- Plain package names (`@factoria-js/orm`, `@factoria-js/template`); the CLI command is `fct` ([§3](03-component-names.md), [ADR 0004](../adr/0004-plain-names-and-fct-cli.md)).
- MIT license; one lockstep version for every package ([§15](15-releases-and-compatibility.md), [ADR 0005](../adr/0005-mit-license.md), [ADR 0017](../adr/0017-lockstep-package-versions.md)).

## Sections

| § | File | Contents |
|---|---|---|
| 1 | [Vision](01-vision.md) | What the framework is and what can be swapped |
| 2 | [Principles](02-principles.md) | The five rules every design decision follows |
| 3 | [Component names](03-component-names.md) | Package and command names, Laravel equivalents |
| 4 | [Architecture](04-architecture.md) | Layer diagram |
| 5 | [Package map](05-package-map.md) | Core and optional packages |
| 6 | [Core](06-core.md) | Container, `inject()`, providers, lifecycle, config, env, errors |
| 7 | [HTTP](07-http.md) | Driver contract, routing, controllers, built-in behavior, SSE and WebSocket |
| 8 | [Database](08-database.md) | Driver contract, query builder, ORM, search |
| 9 | [View](09-view.md) | View contract, template engine, Inertia, Vue |
| 10 | [CLI `fct`](10-cli.md) | Commands |
| 11 | [Application structure](11-application-structure.md) | Folders of a Factoria app |
| 12 | [Repository structure](12-repository-structure.md) | Framework monorepo layout and tooling |
| 13 | [Plugin system](13-plugin-system.md) | `definePlugin`, lifecycle, hooks, `extend.*`, compatibility |
| 14 | [Lessons from other frameworks](14-lessons-from-other-frameworks.md) | Sourced problems and the decisions they led to |
| 15 | [Releases and compatibility](15-releases-and-compatibility.md) | SemVer promise, support, publishing, supply chain |
| 16 | [Documentation](16-documentation.md) | Diátaxis structure for the docs site |
