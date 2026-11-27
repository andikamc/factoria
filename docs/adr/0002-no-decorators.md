# 0002. No decorators; run TypeScript directly on Node

- **Status:** Accepted
- **Date:** 2026-11-03

## Context

The first draft used TC39 decorators (`@Controller`, `@Get`, `@Singleton`) because NestJS's legacy decorators and `reflect-metadata` are a known pain point ([§14.1](../design/14-lessons-from-other-frameworks.md#141-dependency-injection)).

Node 26 runs `.ts` files by stripping types only. Its documentation states that decorators produce a parser error, and that `enum`, `namespace` with runtime code, parameter properties, and tsconfig `paths` are unsupported. Running a file with a decorator and a file with an `enum` on Node 26.13.0 both failed; a plain typed file ran (tested). Node also refuses to strip types inside `node_modules`.

## Decision

We will not use decorators or any TypeScript syntax that needs transformation. Controllers use `defineController()` with `get()`/`post()` route builders, services use `inject()`, commands use `defineCommand()`, and models use `Model.define()`. We will compile with `erasableSyntaxOnly` and `verbatimModuleSyntax` so the compiler rejects such syntax. Internal imports use `package.json` subpath imports (`#app/*`) with `.ts` extensions. Published packages ship compiled `.js` plus `.d.ts`.

## Consequences

- Application code runs with `node --watch` in development, with no build step.
- `params`, `query`, and `body` types are inferred from route builders, which may stress the type checker; this is measured by a Phase 0 spike ([ADR 0008](0008-phase-0-spike-results.md)).
- Developers coming from NestJS or Angular lose a familiar style.
- TypeScript 7.0.2 with `erasableSyntaxOnly` rejects `enum` with error TS1294 (tested).

See [§2](../design/02-principles.md), [§6](../design/06-core.md), [§7](../design/07-http.md), and [§14.6](../design/14-lessons-from-other-frameworks.md#146-node-platform-and-web-standards).
