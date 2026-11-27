# 0015. GitHub for code and CI; packages on the Factoria registry

- **Status:** Accepted. Confirms the CI part of [ADR 0010](0010-mariadb-default-and-github-actions.md).
- **Date:** 2026-11-28

## Context

The repository lives on GitHub (`andikamc/factoria`, private). The packages need a registry that apps can install from.

Facts **(tested on 2026-11-28)**:

- The `@factoria` scope on the public npm registry already belongs to another publisher (`@factoria/core` 1.0.0, 2021), so the packages cannot be published there, and an app that installs `@factoria/core` from npmjs.org gets that other package.
- GitHub Packages only accepts an npm scope equal to the owning account or organization ([GitHub: Working with the npm registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry)), and the GitHub account `factoria` belongs to someone else.
- pnpm 12 ignores `${VAR}` references and every credential in a project `.npmrc` ([pnpm: Authentication settings](https://pnpm.io/npmrc)).

## Decision

- **Code and CI on GitHub.** CI is `.github/workflows/ci.yml` on GitHub-hosted `ubuntu-24.04` runners, with Node and pnpm installed by `actions/setup-node` and `pnpm/action-setup`, pinned to full commit SHAs. The Docker engine suites run on those runners, which have Docker.
- **Packages on the Factoria registry**, `https://registry.factoria.id/`: an npm-compatible registry (for example Verdaccio) on the project's own domain, so the `@factoria` name stays. `fct new` writes `@factoria:registry=https://registry.factoria.id/` in the project `.npmrc`. `FACTORIA_REGISTRY` in `packages/console/src/docker.ts` is the one place to change it.
- **Until the registry is up**, apps link the workspace packages (`link:` or `pnpm-workspace.yaml` overrides), as `factoria-web` does.
- **Publishing** is `.github/workflows/publish.yml` with the `NPM_TOKEN` secret (a registry token with publish rights). Its CI and Dockerfile accept `FACTORIA_NPM_TOKEN` for a private registry and send it only when it is set.
- **Code owners** live in `.github/CODEOWNERS` in GitHub's syntax, and `scripts/codeowners-check.ts` follows GitHub's matching.

## Consequences

- The `@factoria/*` import names stay the same whichever registry serves them.
- The registry is one more service to run and back up. Its token is a long-lived secret that must be rotated by hand.
- npm provenance does not apply outside npmjs.org.
