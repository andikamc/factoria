<!-- Copied from docs/how-to/ by scripts/sync-guides.ts. Edit the original, then run it. -->
# How to build and check a production app

`fct build` compiles the app into `dist/`. It compiles each TypeScript file to JavaScript, compiles each view ahead of time, checks every import and view reference, and writes manifests that the running app reads. The build never bakes in config or `.env`.

```sh
fct build                  # dist/, minified, with source maps (no original source), cached in .factoria/cache
fct build --no-minify      # plain JavaScript, easier to read in a stack trace
fct build --no-cache       # ignore the cache and recompile every file
fct build --docker --check # also write a Dockerfile, then check that it copies what exists
fct build --sea            # also build a single executable (Node 26.9 or later)
```

## Build flags

- **`--no-minify`** keeps each file as it was compiled. Minification is on by default, and esbuild transforms each file. It never bundles.
- **`--no-sourcemap`** skips the `.js.map` files. Without them a stack trace points at the minified line, not at your `.ts` file.
- **`--sources-content`** embeds the original TypeScript in each `.js.map`. It is off by default, so `dist/` does not carry your source. The maps still name each `.ts` file and line without it.
- **`--no-cache`** ignores `.factoria/cache` and recompiles everything. Use it when you suspect a stale result.
- **`--no-views`** skips the views step, so `dist/views/` is not written.
- **`--docker`** writes a multi-stage `Dockerfile` and `.dockerignore`. An existing file is left unchanged. See [deploying with Docker](./deploy-docker.md).
- **`--check`** needs `--docker`. It fails when the Dockerfile copies a missing folder or leaves out one the project has.
- **`--sea`** builds a single executable that runs without Node installed. It needs Node 26.9 or later, and it fails on a native addon (`.node` file), which cannot load inside an executable.

## Views in production

`fct build` compiles every `.tpl.html` file under `resources/views` into `dist/views/`. It also writes `dist/views/manifest.json`, which lists each view and component with its layout, fragments and whether it is static.

At run time, outside watch mode, `@factoria-js/template` reads that manifest and imports the precompiled modules. The app then:

- never reads `resources/views`, so the `.tpl.html` sources do not need to ship;
- never writes `storage/views`. The app needs no write access to compile a view, which matters in a read-only container, under `fct start --permission`, and in a single executable.

If `dist/views/manifest.json` is missing, the engine compiles views into `storage/views` on the first render. That works in development, but a read-only container cannot write there. Keep `dist/views/` in the image or the executable.

## Incremental cache

Each build stores every compiled output once, under its sha256 hash, in `.factoria/cache`. A file is recompiled only when its content, the build options or the compiler version changed. Otherwise its previous output is reused, and the build reports how many artifacts came from the cache.

The cache is only an accelerator. Delete `.factoria/` at any time, or pass `--no-cache`, and the next build is a full build. The folder is in `.gitignore`.

A cache hit still runs the import check. If you delete a file that another file imports, the build fails even when the importing file did not change.

## The build manifest

`dist/manifest.json` describes the whole build:

- **`modules`**: each compiled file, keyed by its source path, with its output path, a hash, its size and the specifiers it imports.
- **`views`**: the count of views and how many are static. Present only when the app has views.
- **`routes`**: `{ count, entries }`, the statically extracted routes. Each entry has `method`, `path`, `normalizedPath`, `file`, `line` and `column`, and `name` or `version` when they are literals. Present when at least one route is found. Routes under a group whose prefix or version is not a literal are not listed. Two routes that conflict emit an `FCT_E098` warning naming the earlier route; the build still succeeds.
- **`buildHash`**: a hash of every module and view output. It changes whenever the compiled code changes, so you can compare two builds.
- **`stats`**: the counts of compiled, cached and static files, and the sizes before and after minification.

The file is for tools and for checking a release. The app does not read it at run time.

## Compiled JSON serializers

`@factoria-js/compiler` exports two serializers for a JSON Schema draft 2020-12 schema, such as the output of `toJsonSchema` in `@factoria-js/validator`. Neither uses `eval` or `new Function`.

- `createSchemaSerializer(schema)` builds the encoder once and returns a function that turns a value into JSON text. Its output equals `JSON.stringify` for values that match the schema.
- `compileSchemaSerializer(schema, exportName)` returns the source of a self-contained ES module that exports `exportName(value)` (default `serialize`). Write it to a file and load it with `import()`. It throws `FCT_E098` when `exportName` is not a valid identifier.

```ts
import { createSchemaSerializer } from '@factoria-js/compiler'

const toJson = createSchemaSerializer({ type: 'object', properties: { id: { type: 'integer' } } })
toJson({ id: 7 }) // '{"id":7}'
```

## Build-time diagnostics

A build with any error stops before it writes `dist/`, and the previous `dist/` stays as it was. The error is `FCT_E098`, and its message lists each problem as `file:line:column`.

- **`FCT_E098`, a broken import.** A relative import names a file that does not exist. The message names the specifier and the line. Check the path. You can write the `.ts` name, and the build rewrites it to `.js`.
- **`FCT_E098`, a TypeScript error.** A file could not be stripped of its types. The message names the file.
- **`FCT_E109`, a view problem.** The build reports these at build time, not on the first request. They cover:
  - a `@layout` that names a view that does not exist, or a layout chain that loops back on itself;
  - an `<x-name>` component that does not exist;
  - a literal `@include('name')` of a view that does not exist;
  - a `@renderFragment('name')` of a fragment the view does not define.

Fix each one at the line the message names, then build again. The language server reports the same `FCT_E109` errors while you edit.

## Verifying container builds

Run `fct build --docker --check` in CI. It checks the generated Dockerfile and fails when a copied path is missing.
