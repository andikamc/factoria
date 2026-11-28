# 0008. Phase 0 spike results: type-check budget and property tests

- **Status:** Accepted (2026-11-25, approved by the maintainer)
- **Date:** 2026-11-04

## Context

The roadmap asks for three Phase 0 spikes, each ending with a pass/fail result recorded in an ADR:

1. Type-check budget: generate an app with 200 routes and 50 models and measure `tsc`.
2. WebSocket: run the in-house server against the Autobahn TestSuite.
3. Parsers and escaping: `fast-check` properties for the router, template engine, and query builder.

## Decision

We record these results (Node.js 26.13.0, TypeScript 7.0.2, Apple Silicon):

| Spike | Setup | Result |
|---|---|---|
| Type-check budget | `scripts/typecheck-budget.ts`: 20 controllers × 10 routes with typed params, query, body, and response schemas from `@factoria-js/validator`, plus generated `RouteRegistry` types and a `routeFrom()` call; 269 files | **Pass** **(tested)**: full `tsc` 0.35–0.51 s, check time 0.18 s, 110,411 instantiations, 60,819 types (3 runs) |
| Router properties | `packages/http/test/pattern.property.test.ts`, 7 properties at fast-check 4.10.2 default run count | **Pass** **(tested)**: `compilePattern` only ever throws FCT_E045 and `splitPath` only FCT_E047; patterns round-trip their param values; literal mismatches and extra segments never match; `/`, `\` and NUL never pass as a param; no `.`/`..` wildcard segment; reserved names rejected. No failing seed was found, so no regression seeds are stored |
| Type-check budget with models (added in Phase 4) | The same app plus 50 `@factoria-js/orm` models: 10 columns each, a `belongsTo` and a `hasMany` chained between models, a scope, and a typed `query().apply().where().with()` and `create()` per model; 386 files | **Pass** **(tested)**: full `tsc` 0.18–0.22 s, 180,041 instantiations, 82,406 types (3 runs). The models add about 1,400 instantiations each |
| Query builder escaping (added in Phase 3) | `packages/database/test/compiler.test.ts`: every identifier either throws FCT_E075 or quotes to exactly its own parts; bound values never appear in SQL, on all three dialects | **Pass** **(tested)** |
| Template engine, WebSocket | — | **Not run**: `@factoria-js/template` and the WebSocket server do not exist yet (Phases 5 and 6b) |

We set these budgets (proposal):

- **Full `tsc` of the generated app ≤ 10 s, and ≤ 2,500,000 instantiations.** `node scripts/typecheck-budget.ts --check` exits 1 when either is exceeded. Wall time varies by machine, so CI should gate on instantiations and only report time.
- **Property tests run with every `pnpm test`.** A failing seed found later is added to the test file as a fixed case.

## Consequences

- Inferred route types cost about 550 instantiations per route, and ORM models about 1,400 each. The full 200-route, 50-model app uses 7 % of the instantiation budget.
- `fast-check` becomes a devDependency of `@factoria-js/http` only. It is MIT-licensed, has one dependency, and was older than `minimumReleaseAge` when added.
- The spike row stays open in this ADR until the remaining four spikes report; a later ADR supersedes it with their results.
