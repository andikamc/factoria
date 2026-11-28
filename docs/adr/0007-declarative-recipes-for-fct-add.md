# 0007. Declarative recipes for `fct add`

- **Status:** Accepted (2026-11-25, approved by the maintainer)
- **Date:** 2026-11-04

## Context

asks for recipe-based `fct add`: detect the package manager, install, copy config, add `.env.example` keys, codemod config files, show a diff, ask for confirmation, and print next steps. Its acceptance criteria are that `fct add` for a first-party package produces a working app, and that declining the diff leaves files unchanged. The design names Symfony Flex as the model ([§7](../design/07-http.md), [§14.7](../design/14-lessons-from-other-frameworks.md#147-framework-and-tooling-ecosystem)). Design [§5](../design/05-package-map.md) also says each extension package exports a `configure()` function for `fct add`.

A recipe that is a function (`configure()`) runs arbitrary package code in the developer's project before they have seen any change, so a confirmation prompt cannot protect them. A recipe that edits TypeScript needs a parser; the TypeScript compiler is only a dev dependency, and adding one at runtime would break the zero-runtime-dependency rule ([ADR 0006](0006-monorepo-tooling-and-locked-contracts.md)).

Facts verified on Node.js 26.13.0 **(tested)**:

- `node:module` `stripTypeScriptTypes()` throws `ERR_INVALID_TYPESCRIPT_SYNTAX` on malformed input, so it can validate a codemod result without a compiler.
- Node refuses to strip types under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so published recipes must be `.js`.
- Inside the framework workspace, `pnpm add --workspace @factoria-js/http --offline` links the local package, while a plain `pnpm add` tries the public registry and fails.

## Decision

We will make recipes **data**, declared with `defineRecipe()` in `@factoria-js/console`. A recipe lists the following, and nothing else:

- imports and plugin expressions for `factoria.config.ts`;
- files to create;
- `.env.example` keys;
- dependencies;
- next steps.

`fct add` will:

1. Resolve a built-in recipe (`http`, `validator`, `testing`) or the default export of the package's `./recipe` subpath. Nothing else in the package is loaded.
2. Plan every change in memory. Config edits come from a string-and-comment-aware text codemod limited to `export default defineConfig({ … })` or `export default { … }` with a literal `plugins` array, and each result is checked with `stripTypeScriptTypes()`. Any other shape, or an existing file with other content, stops the command with FCT_E064 and the manual change.
3. Show the install command and a line diff, then ask for confirmation. Without a TTY the answer is no unless `--yes` is passed.
4. Install first, with the detected package manager. Inside a pnpm workspace that contains every package, it uses `pnpm add --workspace`. Files are written only after a successful install (FCT_E065 otherwise).

This replaces the `configure()` export named in design §5; the design is updated in the same change.

## Consequences

- No package code runs before the user confirms, and a declined or failed run changes nothing (tested).
- Recipes cannot express arbitrary edits. A package that needs more prints next steps, or ships a new recipe field through a later ADR.
- The codemod refuses configs it does not understand rather than guessing, so `fct add` can fail on hand-structured configs. The error says what to change by hand.
- First-party recipes live in `@factoria-js/console`, so `fct add http` works before `@factoria-js/http` is installed. They must be kept in step with the packages they configure.
