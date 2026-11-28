# 0017. One lockstep version for every package

- **Status:** Accepted
- **Date:** 2026-11-28

## Context

The framework is designed and released as one product: its packages are tested together, its error catalog is shared, and apps upgrade it as one unit. Independent versions would make "which Factoria do you run?" a list of 60 numbers, and let a set of packages that was never tested together end up in one app.

There are no runtime `dependencies` between `@factoria-js/*` packages. Every internal link is a `peerDependency` with `workspace:^`, which `pnpm publish` rewrites to `^<version>`.

## Decision

We will version every `@factoria-js/*` package together:

- `.changeset/config.json` puts every package in one `fixed` group, so `changeset version` moves them all to the same version. A changeset still lists the packages that changed, so each package's `CHANGELOG.md` says what changed in it.
- The release machinery is unchanged: every package whose version moved gets its `@factoria-js/<name>@<version>` tag and is published on the dist-tag its version implies (`1.1.0` → `latest`, `1.1.0-beta.0` → `beta`). With one fixed group, that is every package, all on the same version.
- `fct new` pins each `@factoria-js/*` dependency to the version it had when the CLI was built, which is now the same number for all of them.

## Consequences

- "Factoria 1.1" names one exact, tested set of packages. Bug reports need one number.
- A fix in one package republishes all of them, and their CHANGELOGs get an "Updated dependencies" entry.
- A new package starts at the current framework version.
- `scripts/release-versioning.test.ts` checks the rule with the real `changeset version`: one changeset moves every package to the same new version.
