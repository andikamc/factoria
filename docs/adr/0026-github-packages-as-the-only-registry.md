# 0026. GitHub Packages is the only registry; a change under packages/ publishes automatically

- **Status:** Accepted. Supersedes the registry part of [ADR 0015](0015-github-hosting-and-package-registry.md).
- **Date:** 2026-11-30

## Context

ADR 0015 published every package to npmjs as the primary registry, with GitHub Packages as a mirror, so an app could install without a token. Two facts changed that plan.

Facts **(tested on 2026-11-30)**:

- npmjs rate-limits the creation of new packages. After 25 of the 60 `@factoria-js/*` packages were created, every further new package was refused with `E429 rate limited exceeded`, and still was more than 24 hours later. The token scopes were correct, and the same request succeeded against GitHub Packages.
- GitHub Packages accepted all 60 packages in one staggered run of about five minutes, with no rate limit. Each one was then checked by a real `npm pack` and an install into an empty project.
- GitHub Packages only accepts an npm scope equal to the owning account or organization ([GitHub: Working with the npm registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry)), and always asks for a token, even for a public package. `GITHUB_TOKEN` publishes packages for the workflow's own repository, so a repository outside the `factoria-js` organization needs a classic token with `write:packages`.
- The 25 npmjs packages were 24 hours old, inside npm's 72-hour unpublish window, so they could still be removed. After removal a name and version stay reserved on npmjs for 24 hours.

## Decision

- **GitHub Packages is the only registry.** Every `@factoria-js/*` package is published to and installed from `https://npm.pkg.github.com/`, owned by the GitHub organization `factoria-js`. No workflow publishes to npmjs any more.
- **The 25 packages already on npmjs are still there.** Removing them was attempted and failed: npm answers `E403` for `npm unpublish` with a granular access token that bypasses two-factor authentication, because npm restricted destructive package management to an interactive 2FA challenge (GitHub changelog, 2026-07-31). They are stale copies: no release updates them, and their versions stay reserved. Remove them at npmjs.com, or through npm Support. Until then, a client whose `.npmrc` does not map `@factoria-js` to GitHub Packages resolves those old versions from npmjs.
- **A change under `packages/` publishes by itself.** `.github/workflows/release.yml` triggers on a push to `main` that touches `packages/**`, publishes every package whose version the registry does not have yet, and pushes one `@factoria-js/<name>@<version>` tag per package. The `chore(release):` commit-subject gate is gone: the version bump is the signal.
- **The token is explicit.** Publishing uses the repository secret `GH_PACKAGES_TOKEN` (a classic token with `write:packages`), falling back to `GITHUB_TOKEN` once the repository lives in the `factoria-js` organization.
- **Every install path needs a token**, because GitHub Packages answers 401 even for a public package: `~/.npmrc` for a developer, the `FACTORIA_NPM_TOKEN` repository secret in the generated CI, and a BuildKit secret for `docker build`. `fct new` writes the GitHub Packages registry into the app's `.npmrc` and requires the token, rather than failing at install time with a bare 401.

## Consequences

- An install needs a GitHub account and a token with `read:packages`. That is the price of dropping npmjs, and it makes the packages unsuitable for anonymous consumers.
- `@factoria-js/*` cannot be a dependency of a project that has no GitHub credentials. Such a project has to vendor the packages or read them through a proxy registry that holds the token.
- Removing the npmjs packages frees the scope, but the names and versions stay reserved there for 24 hours, and a return to npmjs would have to publish a version above the removed one.
- The release workflow no longer needs `NPM_TOKEN`; `.github/workflows/publish.yml` publishes a single package to GitHub Packages only.
- Packages published to GitHub Packages start private. Visibility is changed in the organization's package settings, not through the REST or GraphQL API: no endpoint exposes it. All of them were switched to public on 2026-11-30 with `scripts/make-packages-public.ts`, which drives the settings page in a signed-in browser: the 60 workspace packages plus one throwaway probe that still has to be deleted. Public is one-way: GitHub does not allow a package to become private again, and it does not remove the token requirement above.