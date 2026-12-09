# 0028. The support package

- **Status:** Accepted (2026-12-01, approved by the maintainer when the work was requested)
- **Date:** 2026-12-01
- **Relates to:** [ADR 0017](0017-lockstep-package-versions.md) (one version per package), [ADR 0028](0028-batch-5.md) (the batch this package ships in).

## Context

Many framework packages had their own copies of the same small helpers: HTML escaping, plain-object and record checks, cookie reading, media type parsing, snake case, route prefix normalisation and abort reasons. The copies had drifted. The escaping helpers disagreed on which characters they escape, and the inspector and ignition packages escaped differently from the rest.

Hand-written file system code had the same problem. Several packages repeated the same patterns: create a directory and its parents, check that a path exists, write a file through a temporary name and rename it, and read or write JSON. The `node:fs` calls for these patterns were copied in each package.

A shared home for these helpers had to stay free of dependencies, because every package depends on it.

## Decision

1. **`@factoria-js/support` is a dependency-free package.** It exports `escapeHtml`, `isRecord`, `isPlainObject`, `readCookie`, `mediaType`, `snakeCase`, `normalizeRoutePrefix` and `abortReason`. Its README documents each one.
2. **Packages import the helpers and do not redefine them.** Twenty-one packages dropped their own copies. With the file-system move in decision 4, 35 packages declare `@factoria-js/support` as a `workspace:^` peer, following the peer rule of [ADR 0017](0017-lockstep-package-versions.md). `scripts/support-guard.ts` runs in the CI `checks` job and fails when a package defines one of these names again. An exception must be listed in the guard with its reason.
3. **`@factoria-js/support/fs` and `@factoria-js/support/fs/promises` are drop-in re-exports.** `@factoria-js/support/fs` re-exports every export of `node:fs` unchanged (`export *` and the default export), so migrating is a specifier swap with no change in behaviour. `@factoria-js/support/fs/promises` does the same for `node:fs/promises`. The helpers are added beside those exports and never shadow them. Each new name must differ from a `node:fs` name. That is why the existence check is `pathExists`, not `exists`, because `node:fs` exports the callback-style `exists`. Async helpers take the bare name and their synchronous twin ends in `Sync`. The design follows [@nodef/extra-fs](https://jsr.io/@nodef/extra-fs) and [@std/fs](https://jsr.io/@std/fs) (both MIT).
4. **Every direct `node:fs` import goes through the subpaths.** Every `node:fs` and `node:fs/promises` import in `packages/*/src`, `packages/*/test` and `scripts/` imports `@factoria-js/support/fs` or `/fs/promises` instead. `scripts/fs-guard.ts` runs in the CI `checks` job and fails on a direct import, or on `fs` and `fs/promises`. Its `ALLOW_LIST` keeps four scripts on `node:fs`: `scripts/affected-packages.ts`, `scripts/release-channel.ts`, `scripts/release-publish.ts` and `scripts/wait-for-ci.ts`. They run in CI before `pnpm install`, so `@factoria-js/support` is not yet linked. The guard itself and `packages/support/test/fs.test.ts` (which compares the re-exports against `node:fs`) are also allowed. `packages/support/src` is the implementation and is skipped.
5. **One escaping rule for every package.** `escapeHtml` escapes `& < > " ' \`` everywhere. The inspector now uses named entities, and the ignition package now escapes `'` and the backtick, which it did not before. Output that contained those characters changes. The [`@factoria-js/support` README](../../packages/support/README.md) describes the escaping rule.
6. **`readCookie` does not percent-decode.** It returns the value as the client sent it, which is the behaviour of the old copies. Token comparisons see the same bytes the client sent.

## Amendment (2026-12-01)

Decision 1 is widened. `@factoria-js/support` also ships a dependency-free helper toolkit, one subpath per module: `./async`, `./crypto`, `./data`, `./json`, `./net`, `./process`, `./semver`, `./stream`, `./string` and `./url`, beside the existing `./fs` and `./fs/promises`. Each subpath is listed in `exports` and in `publishConfig.exports`, and none is re-exported from the root `src/index.ts`, so the root stays small and tree-shakeable (names such as `sleep` would clash with core).

Placement rule: a general, dependency-free helper goes in a support subpath. A helper that depends on core's own types or behaviour stays in core. The root exports listed in decision 1 gain `escapeXml`, `parseMediaType` and `escapeLike`. The README documents every subpath with its security behaviours.

Because decision 2 covers every root export, `scripts/support-guard.ts` now also guards the three new names. `@factoria-js/database` dropped its own `escapeLike`. Three same-name functions stay on the guard's allow-list with their reason: `escapeLike` in `@factoria-js/admin` (it takes the dialect's backslash flag and strips `%` and `_` otherwise), and `escapeXml` in `@factoria-js/qrcode` and `@factoria-js/sitemap` (exported API in packages that do not declare `@factoria-js/support`). A package swaps a private copy for a support helper only when the output is the same for every input.

## Alternative considered

An earlier design put the helpers in a `@factoria-js/core/support` subpath, so no new package was needed. The maintainer asked for a separate package before the release, so the subpath was dropped and the helpers moved to `@factoria-js/support`.

## Consequences

- Positive: each helper has one implementation and one test suite. A fix to escaping reaches every package on the next release.
- Positive: `@factoria-js/core` does not gain a new export, and the helpers have no runtime dependencies to audit.
- Positive: a `node:fs` call site changes by one import specifier, and `fs-guard` keeps new code on the subpaths.
- Negative: escaping output changes in the inspector and ignition packages. Applications that compare the rendered HTML byte for byte must update their expectations.
- Negative: an application that imports a helper directly has one more package to list.
- Negative: 31 existing packages gain a new `@factoria-js/support` peer in this release, among them `@factoria-js/core`, `@factoria-js/database`, `@factoria-js/auth`, `@factoria-js/console`, `@factoria-js/spreadsheet`, `@factoria-js/i18n`, `@factoria-js/lsp`, `@factoria-js/env-crypt` and `@factoria-js/image-optimizer`. An application that installs one of them must also install `@factoria-js/support`, which a generated app already does through `fct new`.
- Neutral: scripts that CI runs before `pnpm install` stay on `node:fs` (see decision 4).
- Neutral: `support-guard` checks names only, so it does not catch a copy of a helper under a different name.
