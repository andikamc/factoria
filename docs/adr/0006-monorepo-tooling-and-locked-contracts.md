# 0006. Monorepo tooling and locked package contracts

- **Status:** Accepted (2026-11-25, approved by the maintainer)
- **Date:** 2026-11-03

## Context

Phase 0 epic 0.1 needs a workspace, a shared `tsconfig`, and root `typecheck`, `test`, `lint`, and `build` scripts. The design fixes Node.js 26.13.0, TypeScript 7 with `erasableSyntaxOnly` + `verbatimModuleSyntax`, `node --test`, and pnpm 12 ([§12](../design/12-repository-structure.md#tooling)), but names no linter. Several packages (`http`, `validator`, `console`, `testing`) are built in parallel against `@factoria-js/core`, so their public shapes must be fixed before any of them is implemented.

Facts verified on Node.js 26.13.0 **(tested)**:

- `crypto.argon2` (Argon2id), `util.parseEnv`, and `diagnostics_channel.tracingChannel` exist; a `tracePromise` subscriber on `tracing:<name>:{start,end,asyncStart,asyncEnd}` receives every event without importing Factoria.
- `tsc` 7.0.2 and `oxlint` 1.90.0 install under `minimumReleaseAge: 1440`.
- pnpm workspace packages resolve each other's `.ts` sources through symlinks.

## Decision

We will use:

1. **pnpm 12.16.1 workspaces** over `packages/*` and `playground`, with the supply-chain settings of in `pnpm-workspace.yaml`.
2. **One root `tsconfig.json`** (`noEmit`) that type-checks every package, its tests, and the playground; each package has a `tsconfig.build.json` that emits `.js` + `.d.ts` into `dist/` for publishing only. Source imports use explicit `.ts` extensions with `rewriteRelativeImportExtensions`.
3. **`exports` pointing at `src/*.ts`** for development, and `publishConfig.exports` pointing at `dist/` for the published package.
4. **oxlint** as the linter, with `no-eval` and `no-new-func` as errors. It is one native dev dependency with no plugins to configure.
5. **Locked contracts.** Each package has `src/contracts.ts` holding every exported type, the `ERROR_CODES` registry, and the channel names. Implementations import their types from it. A change to a contract file changes a public API and needs an ADR.
6. **No runtime dependencies in v1.0 core packages.** Pino (named in [§5](../design/05-package-map.md)) is replaced by a built-in JSON logger with the same line shape (`level`, `time`, `msg`, bindings) and path redaction, so `core` has zero runtime dependencies; this can be revisited if throughput becomes a problem.

## Consequences

- One `pnpm typecheck` covers every package; there are no project references to keep in sync.
- Parallel work on `http`, `validator`, and `console` cannot drift from `core`, because their types come from contract files that compile first.
- Apps and plugins extend core's types only through `declare module '@factoria-js/core'`, never through `contracts.ts` directly. **(tested)** With tsc 7.0.2, one augmentation that targets `contracts.ts` makes `HookName` lose other packages' hook names.
- Replacing pino with a built-in logger changes [§5](../design/05-package-map.md); the design is updated in the same change.
- oxlint has no type-aware rules; `tsc --strict` remains the type authority.

- **Note (2026-11-25):** the `playground` folder named in decisions 1 and 2 was removed later; the rest stands.
