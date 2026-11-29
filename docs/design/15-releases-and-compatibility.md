# 15. Releases, compatibility, and supply chain

## Compatibility promise

- **SemVer.** Minor and patch releases must not break the public API; breaking changes ship only in major releases.
- **Deprecate first, remove later.** An API scheduled for removal is marked `@deprecated` in JSDoc and calls `process.emitWarning()` with type `DeprecationWarning` and a stable code (`FCT_DEP001`, `FCT_DEP002`, …). Removal happens in the next major release.
- **`@internal`** is not covered and must not be used by plugins; `fct check` warns when a plugin imports an internal path.
- **`@experimental`** may change and lasts at most one minor release before it is stabilized or removed. Breaking changes must be described in the CHANGELOG.
- **Security fixes** may break compatibility when there is no other way.
- The promise is separate from the runtime policy: each major release sets one minimum Node LTS version and does not support older versions.

## Version support (proposal)

One major release per year. Bug fixes for 18 months and security fixes for 2 years after release, following Laravel.

## Package publishing

- **Where.** Packages are published under the `@factoria-js` scope to GitHub Packages (`https://npm.pkg.github.com/`), owned by the GitHub organization `factoria-js` ([ADR 0026](../adr/0026-github-packages-as-the-only-registry.md)). Every package is public, but GitHub Packages asks for a token even for a public package, so every install path carries a GitHub token with `read:packages`. The `@factoria` scope on npmjs belongs to another publisher, which is why the scope is `@factoria-js`.
- **License.** MIT ([`LICENSE`](../../LICENSE), [ADR 0005](../adr/0005-mit-license.md)). Every package ships the same `LICENSE`.
- **How.** A push to `main` that changes anything under `packages/` runs `.github/workflows/release.yml`: full CI, then build and publish every package whose version the registry does not have yet, with the `GH_PACKAGES_TOKEN` secret, and push one release tag per package. `publish.yml` republishes a single package by hand. Published versions carry no npm provenance attestation: publishing from a laptop with a classic token does not generate one, and GitHub Packages does not attach one either.
- **What ships.** Each package publishes `dist/` only; `publishConfig.exports` and `publishConfig.bin` point there. `scripts/publish-paths.test.ts` fails when a published path is not built from `src/` or not inside `files`.
- Changesets manages versions and CHANGELOGs for all packages, as one fixed version group ([ADR 0017](../adr/0017-lockstep-package-versions.md)).

## Dependency supply chain

`pnpm-workspace.yaml` in the framework repo and in the `fct new` template. pnpm reads only auth, registry, TLS, proxy, and local-address settings from `.npmrc`; every other pnpm setting, including those below, must be in `pnpm-workspace.yaml` ([pnpm: Settings](https://pnpm.io/settings)). The root `.npmrc` keeps `engine-strict=true` for npm users. An app's `.npmrc` (from `fct new`) holds only the `@factoria-js` registry mapping: pnpm 12 ignores `${VAR}` and every credential in a project `.npmrc`, so a token, when one is needed, goes in `~/.npmrc` or CI settings.

- The app's own Node version is enforced by `devEngines.runtime` with `onFail: "error"` in `package.json`. **(tested)** With pnpm 12.16.1, install fails on Node 24 with `ERR_PNPM_BAD_RUNTIME_VERSION` and succeeds on Node 26.13.0.
- `engineStrict: true`: dependencies whose `engines` do not match the running Node are rejected too.
- `trustPolicy: no-downgrade`: a version whose trust level dropped compared to earlier releases is rejected.
- `minimumReleaseAge: 1440`: a new version can be installed only after it is one day old.
- `strictDepBuilds` (on by default): dependency build scripts run only when allowed through `allowBuilds`.
- `blockExoticSubdeps` (on by default): transitive dependencies may not come from git or direct tarballs.
- The lockfile must be committed.
