# How to release a new version

Releases use [Changesets](../../.changeset/README.md). Every `@factoria-js/*` package shares one version: a release moves all of them to the same new version ([ADR 0017](../adr/0017-lockstep-package-versions.md)).

1. With every pull request that users would notice, add a changeset:

   ```sh
   pnpm changeset
   ```

   List the packages the pull request changes, each with its bump, so each package's `CHANGELOG.md` says what changed in it:

   ```md
   ---
   '@factoria-js/http': minor
   '@factoria-js/ignition': patch
   ---

   http exports parseStack; ignition uses it.
   ```

   The largest bump listed decides the next framework version. Pick each bump by the [compatibility promise](../design/15-releases-and-compatibility.md):
   - `patch` for fixes;
   - `minor` for new features and deprecations;
   - `major` only for removals of APIs that were deprecated in an earlier minor.
2. To deprecate an API, keep it working and wrap it so it warns once per process with a stable code:

   <!-- no-test -->
   ```ts
   import { deprecated } from '@factoria-js/core'

   /** @deprecated Use `newApi()`. Removed in 2.0.0. */
   export const oldApi = deprecated({ code: 'FCT_DEP001', message: 'oldApi() is deprecated; use newApi().', removedIn: '2.0.0' }, newApi)
   ```

   Codes are never reused. List each one in the release notes.
3. The release manager runs `pnpm changeset version`. Every package moves to the new version, and each package's `CHANGELOG.md` gets an entry. For a prerelease, enter pre mode first (see [Channels](#channels-alpha-beta-stable)). Then run `pnpm install --lockfile-only`.
4. Push the release commit to `main`. When the push changes anything under `packages/`, `.github/workflows/release.yml` starts by itself: it checks which package versions are not yet on GitHub Packages, runs the full static checks, script and unit tests, Docker engine suites and coverage, then publishes and pushes one `@factoria-js/<name>@<version>` tag per package. If every version is already published, the workflow exits without a release. There is no commit-subject rule: the version bump is what triggers a publish, so a change that forgets `pnpm changeset version` publishes nothing new.

   To rehearse or start a release manually, use Actions → Release → Run workflow. `dry_run` defaults to `true`, which rehearses publication without uploading or tagging. Set it to `false` for a real release. `skip_ci` defaults to `false`; use `true` only when full CI has already passed on that exact commit. Publishing needs the repository secret `GH_PACKAGES_TOKEN`, a classic token with `write:packages` for the `factoria-js` organization; once the repository itself lives in that organization, the built-in `GITHUB_TOKEN` publishes without a secret ([ADR 0026](../adr/0026-github-packages-as-the-only-registry.md)).

   `.github/workflows/publish.yml` remains available as a single-package fallback: run it with one release tag and `dry_run=true` to rehearse, or `false` to publish. The tag must match the current package version.

   **Visibility.** A package published to GitHub Packages starts private, and the API cannot change that: the package endpoints are only `GET`, `DELETE` and `POST /restore`, with no visibility field on the GraphQL type. It is a web setting, under *Package settings → Danger Zone → Change visibility*, which needs the package name typed into a confirmation field before the button works. `scripts/make-packages-public.ts` does it for every package through a real Chrome, with a profile you sign in to once:

   ```sh
   node scripts/make-packages-public.ts --list                 # every package
   node scripts/make-packages-public.ts --only core,http        # a few
   node scripts/make-packages-public.ts --dry-run               # read the state, change nothing
   ```

   It reads the result back from the page after each change and reports what it saw, so a package it could not change is listed as failed rather than counted as done. Public is one-way: GitHub does not let a package become private again. Note that public still needs a token to install, as above; it controls who can *see* the package, not who can download it.

5. Apps install from GitHub Packages, and GitHub Packages asks for a token even for a public package, so every install path needs one ([ADR 0026](../adr/0026-github-packages-as-the-only-registry.md)). `fct new` writes `@factoria-js:registry=https://npm.pkg.github.com/`, and the app needs a GitHub token with `read:packages`:
   - locally, in `~/.npmrc` as `//npm.pkg.github.com/:_authToken=${FACTORIA_NPM_TOKEN}` (never in the project `.npmrc`: pnpm 12 ignores credentials there);
   - in the app's CI, as the repository secret `FACTORIA_NPM_TOKEN`, which the generated workflow requires;
   - in Docker, as a build secret: `docker build --secret id=FACTORIA_NPM_TOKEN,src=token.txt .`.
6. Before releasing, `scripts/publish-paths.test.ts` checks that every published `exports` and `bin` path is built and shipped; to see what a package really contains, `pnpm build` then `pnpm pack` in its folder.

## Channels: alpha, beta, stable

A release goes out on one of three channels. The channel is part of the version, and `scripts/release-channel.ts` turns it into the npm dist-tag the release workflows publish under. Without that, pnpm puts every version on `latest`, betas included.

| Channel | Version | Dist-tag | Meaning | Install |
|---|---|---|---|---|
| alpha | `1.1.0-alpha.0` | `alpha` | Still being built; the API may change | `pnpm add @factoria-js/core@alpha` |
| beta | `1.1.0-beta.0` | `beta` | Feature-complete and tested; waiting for real use | `pnpm add @factoria-js/core@beta` |
| stable | `1.1.0` | `latest` | Used in production without problems | `pnpm add @factoria-js/core` |

`rc` (`2.0.0-rc.1`) is accepted too, for a major release. Any other prerelease name fails the publish.

Apps on `^1.0.0` never receive an alpha or a beta: a SemVer range does not match a prerelease unless it names one. A project made with a beta `fct new` pins `^1.1.0-beta.0`, which takes every later `1.1.0-beta.N` and then `1.1.0`, so it moves to stable without an edit.

**Start a beta** (the same with `alpha`):

```sh
pnpm changeset pre enter beta
pnpm changeset version          # every package moves to e.g. 1.1.0-beta.0
pnpm install --lockfile-only
git commit -am "chore(release): v1.1.0-beta.0"
git push origin main
```

**Fix during the beta**: add a changeset as usual, then `pnpm changeset version` gives `1.1.0-beta.1`. Commit and push to `main`; the push under `packages/` publishes it.

**Make it stable** once the pilot runs on it:

```sh
pnpm changeset pre exit
pnpm changeset version          # 1.1.0; each CHANGELOG lists everything from the betas
pnpm install --lockfile-only
git commit -am "chore(release): v1.1.0"
git push origin main
```

Publishing a stable version also moves each prerelease tag still pointing at an older version (`beta` at `1.1.0-beta.0` after `1.1.0`) to the stable, so `@beta` never installs something older than `latest`. A prerelease tag already ahead, such as `alpha` at `1.2.0-alpha.0`, is left alone.

While in pre mode, `.changeset/pre.json` exists and `.changeset/pre/` keeps the changesets already released in a beta, so the stable CHANGELOG can list them. Commit both. After the stable release `pre.json` is gone; delete the `.changeset/pre/` folder in the same commit. To list every package with its version and channel: `node scripts/release-channel.ts`.

**Support window (proposal):**
- Each major gets 18 months of bug fixes and 2 years of security fixes.
- Each major supports one minimum Node.js LTS (26 for 1.x).
