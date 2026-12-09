# 0001. Node.js 26 LTS only, no backward compatibility

- **Status:** Accepted
- **Date:** 2026-11-03

## Context

Node.js 26.13.0 'Lithium' became LTS in October 2026. It ships features the framework relies on: TypeScript type stripping, a stable `TracingChannel` in `node:diagnostics_channel` (since 26.8), `node:sqlite`, `crypto.argon2`, `crypto.randomUUIDv7`, `Temporal`, built-in zstd, the permission model, and `--build-sea`. Supporting older Node versions would require polyfills, fallbacks, and version checks for each of these.

Node 26 no longer bundles Corepack, so the package manager must be installed separately.

## Decision

We will support only Node.js 26 LTS, version 26.13.0 or newer. We will pin `26.13.0` in `.node-version` and declare `>=26.13.0` in both `engines` and `devEngines.runtime` (with `onFail: "error"`) in `package.json`. Framework code will use Node 26 APIs directly, with no polyfills, fallbacks, or runtime version checks. We will use pnpm 12, declared in `packageManager`.

Each future major release sets exactly one minimum Node LTS version.

## Consequences

- Install fails early on older Node: npm reports `EBADDEVENGINES` and pnpm 12.16.1 reports `ERR_PNPM_BAD_RUNTIME_VERSION` on Node 24, while Node 26.13.0 succeeds (tested).
- The code base stays smaller because there are no compatibility branches.
- Teams on older Node must upgrade before adopting Factoria.
- Contributors install pnpm themselves, e.g. `npm i -g pnpm@12`.

See [§12 Tooling](../design/12-repository-structure.md#tooling) and [§15](../design/15-releases-and-compatibility.md).

**Amended (2026-12-01):** minimum raised to 26.14.0 to include the Node.js 26.13.1 security fixes (CVE-2026-123828…126051).
