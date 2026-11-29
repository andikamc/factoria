# 0015. GitHub for code and CI; packages as `@factoria-js/*` on npmjs, mirrored to GitHub Packages

- **Status:** Accepted, except the two-registry part, which [ADR 0026](0026-github-packages-as-the-only-registry.md) supersedes: GitHub Packages is now the only registry. Confirms the CI part of [ADR 0010](0010-mariadb-default-and-github-actions.md).
- **Date:** 2026-11-28

> **Superseded in part by [ADR 0026](0026-github-packages-as-the-only-registry.md).** The scope, the GitHub hosting and CI decisions below still hold. The "npmjs is the primary registry" and "GitHub Packages is a mirror" decisions do not: npmjs was dropped when it rate-limited new packages, and GitHub Packages became the only registry.

## Context

The repository lives on GitHub (`andikamc/factoria`). The packages need a registry that apps install from without a token.

Facts **(tested on 2026-11-28)**:

- The `@factoria` scope on npmjs.org belongs to another publisher (`@factoria/core` 1.0.0, 2021), so the packages cannot be published under it, and an app that installs `@factoria/core` from npmjs.org gets that other package.
- `@factoria-js` is free: `https://registry.npmjs.org/-/org/factoria-js/package` answers 404 and no `@factoria-js/*` package exists. The GitHub account `factoria-js` is free too.
- GitHub Packages only accepts an npm scope equal to the owning account or organization ([GitHub: Working with the npm registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry)), and installs from it always need a token.
- pnpm 12 ignores `${VAR}` references and every credential in a project `.npmrc` ([pnpm: Authentication settings](https://pnpm.io/npmrc)).

## Decision

- **The npm scope is `@factoria-js`**, the same on both registries. Only the scope changes: the framework stays "Factoria", the CLI stays `fct`, and errors, config, headers and tables keep their `FCT_` / `factoria` names.
- **npmjs is the primary registry.** `fct new` writes `@factoria-js:registry=https://registry.npmjs.org/` in the project `.npmrc`, so `pnpm install` needs no token. `FACTORIA_REGISTRY` in `packages/console/src/docker.ts` is the one place to change it.
- **GitHub Packages is a mirror.** Every release is published to `https://npm.pkg.github.com/` under the same names, by the GitHub organization `factoria-js` (the scope must equal the owner). An app can point its `.npmrc` there instead, with a `read:packages` token in `~/.npmrc` or the `FACTORIA_NPM_TOKEN` CI secret.
- **Publishing.** `.github/workflows/release.yml` publishes to npmjs with the `NPM_TOKEN` secret (an npm automation token of the `factoria-js` npm organization) and pushes the release tags, then publishes the same packages to GitHub Packages with the built-in `GITHUB_TOKEN` (`node scripts/release-publish.ts --skip-tags`). `publish.yml` republishes one package to both, by hand.
- **Code and CI on GitHub.** CI is `.github/workflows/ci.yml` on GitHub-hosted `ubuntu-24.04` runners, with actions pinned to full commit SHAs. Code owners live in `.github/CODEOWNERS` in GitHub's syntax.

## Consequences

- Imports read `@factoria-js/http`, `@factoria-js/core`, and so on. The scope can no longer be confused with the other `@factoria` publisher.
- Two prerequisites, set up once by the owner: the npm organization `factoria-js` (with an automation token stored as `NPM_TOKEN`), and the GitHub organization `factoria-js` that owns the GitHub Packages mirror. The built-in `GITHUB_TOKEN` publishes packages associated with the workflow's repository ([GitHub: About permissions for GitHub Packages](https://docs.github.com/en/packages/learn-github-packages/about-permissions-for-github-packages)), so the repository should live in that organization (`factoria-js/factoria`). While it stays under another account, store a classic token with `write:packages` for the organization as the `GH_PACKAGES_TOKEN` secret; the workflows use it before `GITHUB_TOKEN`.
- The npm prerequisites below no longer apply: [ADR 0026](0026-github-packages-as-the-only-registry.md) dropped npmjs, so `NPM_TOKEN` and the npm organization are not used. Published versions carry no npm provenance attestation, because publishing from a laptop with a classic token does not generate one; trusted publishing through a CI workflow would.
