# 0004. Plain package names and the `fct` CLI

- **Status:** Accepted
- **Date:** 2026-11-03

## Context

The first draft used brand names: ORM "Strata", template engine "Sabre", CLI `sam`. On 3 Nov 2026 the unscoped npm names `strata` (an HTTP server) and `sabre` were already taken, and "Sabre" is a trademark of Sabre Corporation. Brand names also force newcomers and plugin authors to learn a vocabulary before they can find anything.

For the CLI, the npm package `fct` exists (a semver helper, last updated 2022) but installs no `fct` binary. Homebrew has no `fct` formula. Two small Python tools also install an `fct` command, in a different ecosystem. The CLI ships from `@factoria-js/console`, not from a package named `fct`. `@factoria-js/orm` and `@factoria-js/template` were unclaimed.

## Decision

We will name components by function: `@factoria-js/orm`, `@factoria-js/template` (files `.tpl.html`), and the CLI command `fct` from `@factoria-js/console`.

## Consequences

- Package names describe what they do; documentation can still give components nicknames later without renaming packages.
- A machine with one of the two Python `fct` tools installed would have a command collision; the risk is low.
- The `@factoria-js` scope must be reserved on the internal registry.

See [§3](../design/03-component-names.md).
