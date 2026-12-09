# 0030. The AOT compiler, `@factoria-js/compiler`

- **Status:** Accepted (2026-12-06, approved by the maintainer when the work was requested)
- **Date:** 2026-12-06
- **Relates to:** [ADR 0001](0001-node-26-lts-only.md) (Node.js 26 only), [ADR 0002](0002-no-decorators.md) (run TypeScript directly on Node).

## Context

`fct build` used to rewrite import specifiers with regular expressions. A regular expression cannot tell an import from a string or a comment that contains the same text, so some specifiers were rewritten wrongly and some were missed.

Views were compiled only at run time. The first render of a `.tpl.html` file wrote a module into `storage/views`. That fails in a read-only container, and it cannot work in a Node single executable (SEA), which has no writable app folder.

Every `fct build` recompiled every file, even when nothing had changed. A build also could not tell whether a view named a layout, component, include or fragment that does not exist. Such a mistake surfaced only when the page was rendered.

## Decision

1. **`@factoria-js/compiler` is a new package with no third-party runtime dependency.** `esbuild` stays optional. `fct build` passes it in as a `CompilerMinifier` from `@factoria-js/console`, so the compiler never imports it.
2. **A real JavaScript and TypeScript lexer replaces the regular expressions.** It tracks comments, strings, nested template literals, and the difference between a regular expression and a division. `scanModuleSpecifiers` finds the specifiers in import, export and dynamic import positions. `rewriteRelativeSpecifiers` rewrites `.ts` to `.js` and `.mts` to `.mjs`. `checkRelativeImports` reports a relative specifier whose target does not exist.
3. **A template IR optimizer runs before code generation.** It folds constant expressions, removes branches that can never run, folds escaped literal output into constants, joins adjacent text, and marks a view `staticOnly` when nothing in it is dynamic. `verifyViewGraph` then checks the static view graph at build time. It reports a missing `@layout`, a circular layout chain, an unknown `<x-…>` component, a literal `@include` of a missing view, and a `@renderFragment` of a fragment the view does not define. The language server runs the template compiler on each change, so `FCT_E109` errors also appear in the editor.
4. **Production views come from a manifest.** `fct build` writes `dist/views/manifest.json` (`ViewsManifest`, version 1). Outside watch mode, `@factoria-js/template` loads that manifest and imports the precompiled modules. It does not read `resources/views`, and it does not write `storage/views`. This works on a read-only file system and in a Node SEA. Without a manifest, the engine falls back to compiling at run time.
5. **Builds are incremental through a content-hash cache in `.factoria/cache`.** Each output is stored once under its sha256. A cache entry is reused only when its input hash matches and every stored output still exists. Each module is keyed by its own source and options, so an edit recompiles only that module. A cache hit still runs the import check, so a deleted import target fails the build even when the importing file did not change.
6. **The build writes `dist/manifest.json`.** It lists each module with its source, output, hash, size and imports, plus the views summary, the extracted static routes, and the build statistics. Routes are read from the source tokens by `extractRoutes`, so a route in a comment or a string is never listed. `detectRouteConflicts` warns with `FCT_E098` when two routes share a normalized path and version and their methods are equal or either is `ANY`; `:id` and `:userId` count as the same path. A warning does not fail the build. Its `buildHash` changes whenever a module or view output changes.
7. **Zero-eval JSON Schema serializers.** `createSchemaSerializer` builds a closure encoder plan for a JSON Schema draft 2020-12 object, and `compileSchemaSerializer` emits a self-contained ES module (`export function serialize(value)`) with no `eval` or `new Function`.
8. **Any error stops the build.** A build with errors throws `FCT_E098`, and `dist/` is left as it was. Import and transpile failures are `FCT_E098`. View graph and template failures are `FCT_E109`. The output is replaced only after a complete successful build.

## Rejected alternatives

- **A full JavaScript minifier written from scratch.** Minification is a solved problem, and esbuild is already a dependency of the dev-only console. Writing our own would only add risk, so minification stays pluggable.
- **A native Rust or Go binary.** It would need a second toolchain and a platform matrix, and it would break ADR 0001, which allows Node.js 26 only.

## Consequences

- Positive: no third-party runtime dependency in the compiler. The import check is exact, because the lexer does not read strings or comments as code.
- Positive: production views need no writable folder at run time. They work in read-only containers and in Node SEA executables.
- Positive: rebuilds reuse unchanged output. A broken view reference fails the build instead of a request.
- Negative: the lexer and the optimizer are code we maintain. They are tested against the cases that matter, and a new syntax form needs a new test.
- Negative: a deployment that copies `dist/` without `dist/views/manifest.json` falls back to compiling views into `storage/views`, which a read-only container cannot write.
- Negative: `FACTORIA_COMPILER_VERSION` is part of every cache key. Changing the emitted output means bumping it, which invalidates every cached build once.
- Neutral: the compiler is at version 0.1.0 and its public types may still change before 1.0.

## Amendment (2026-12-07)

Decision 6 is unchanged, but the source maps it describes no longer embed the original source by default. The first `fct build` with maps wrote each `.js.map` with `sourcesContent`, which held the full TypeScript of every app file. The image then shipped the app's source in `dist/`.

- `CompileProjectOptions.sourcesContent` defaults to `false`. The pipeline removes `sourcesContent` from each written map unless it is `true`. The minifier still asks esbuild for the content, so the opt-in works for any minifier.
- `sourcesContent` is part of the options fingerprint, so a cached map that has content is never reused for a build without it, and the reverse. `BuildManifest.sourcesContent` records the setting.
- `fct build --sources-content` opts back in.
- Stack traces do not need the content. `mappings` and `sources` are enough for `node --enable-source-maps` to name the `.ts` file and line, and a test proves it.
