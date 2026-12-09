# @factoria-js/compiler

- **Version**: `1.3.0`
- **Directory**: `packages/compiler`
- **Description**: Factoria AOT compiler: strips TypeScript, rewrites relative specifiers, optimizes compiled templates and writes a content-hash cached build with manifests

## README

# @factoria-js/compiler

The AOT compiler behind `fct build`. It strips TypeScript types, rewrites relative `.ts` import specifiers to `.js`, optimizes compiled templates, checks the static view graph and extracts the static routes. It writes a content-hash cached build with manifests. It has no third-party runtime dependency.

## What it is, and what it is not

`compileProject()` is the whole build: it reads a project, writes `dist/`, and returns the manifest and every diagnostic. The smaller functions (`compileSource`, `rewriteRelativeSpecifiers`, `checkRelativeImports`, `optimizeTemplate`, `verifyViewGraph`, `extractRoutes`, `detectRouteConflicts`, the serializers) are the same steps on their own, for tools and tests.

`fct build` is the normal way to use it. It passes in an esbuild minifier. This package never imports esbuild.

## Install

```sh
pnpm add @factoria-js/compiler
```

The package has peer dependencies on `@factoria-js/core` and `@factoria-js/support`. `@factoria-js/template` is optional. It is needed only for views, because `compileProject()` loads it when the project has a views folder.

## Build a project

```ts
import { compileProject } from '@factoria-js/compiler'

const result = await compileProject({
  root: process.cwd(),
  outDir: 'dist',
  minify: false,
})

console.log(result.manifest.stats.compiledModules, 'modules compiled')
```

`compileProject()` compiles every `.ts` file under `root`, except `node_modules`, `tests`, `test`, `coverage`, `storage`, dot-folders, `.d.ts` and `.test.ts` files. It compiles every `.tpl.html` file under `resources/views` (or `viewsDir`). A component is a view under `components/`.

Any error diagnostic throws `FCT_E098` and leaves `outDir` unchanged. Warnings, such as duplicate routes, are returned in `result.diagnostics` and do not fail the build.

The options are typed as `CompileProjectOptions`:

| Option | Default | Meaning |
| --- | --- | --- |
| `root` | — | The project folder. Required. |
| `outDir` | — | Where the output goes. Must be inside `root` and must not contain it. Required. |
| `viewsDir` | `resources/views` | The folder of `.tpl.html` files. |
| `componentsDir` | `components` | The sub-folder of `viewsDir` that holds components. |
| `compileViews` | `true` | Set `false` to skip views. |
| `cache` | `true` | Set `false` to ignore the cache and recompile everything. |
| `cacheDir` | `<root>/.factoria/cache` | Where the cache lives. |
| `minify` | `false` | Minify each output. Needs a `minifier`. |
| `sourcemap` | `false` | Write a `.js.map` next to each minified file. |
| `sourcesContent` | `false` | With `sourcemap`: embed the original TypeScript in each map. Off, the map has `mappings` and `sources` only, so stack traces still name the `.ts` file and line. Part of the cache key. |
| `minifier` | — | A `CompilerMinifier` (`{ id, minify(code, file, sourcemap) }`). Its `id` is part of the cache key. |
| `checkImports` | `true` | Check that every relative import exists. |
| `concurrency` | 2 to 8 | How many modules compile at once. |
| `skipDirs` | `node_modules`, `tests`, `test`, `coverage`, `storage` | Folder names not to enter. |

The result is a `CompileProjectResult`: `outDir`, `manifestPath`, `viewsManifestPath` (when there are views), `manifest` and `diagnostics`.

## Compile one source

`compileSource()` strips the types and rewrites relative specifiers. It does not check the files on disk.

```ts
import { compileSource } from '@factoria-js/compiler'

const js = compileSource(`import { user } from './user.ts'\nexport const name: string = user.name\n`)
// import { user } from './user.js'
// export const name         = user.name   (the type is erased; spacing is kept)
```

`rewriteRelativeSpecifiers()` rewrites only the specifiers of import, export and dynamic import statements. `rewriteSpecifier()` rewrites one. Each maps `.ts` to `.js` and `.mts` to `.mjs`. A string or a comment that looks like an import is left alone.

```ts
import { rewriteRelativeSpecifiers } from '@factoria-js/compiler'

const note = "// import './a.ts' stays as written"
const out = rewriteRelativeSpecifiers(`import './a.ts'\n${note}\n`)
```

## Check imports

`checkRelativeImports()` reports each relative specifier whose target does not exist. A `.js` specifier also matches its `.ts` source.

```ts
import { checkRelativeImports } from '@factoria-js/compiler'

const problems = checkRelativeImports(
  "import { x } from './missing.ts'\n",
  'app/main.ts',
  '/project',
  new Set(['app/main.ts']),
)
// problems[0]: FCT_E098, line 1, column 20, message: Cannot find the module "./missing.ts"
```

## Templates

`optimizeTemplate()` folds constant expressions, removes branches that cannot run, joins adjacent text, and marks a view `staticOnly` when nothing in it is dynamic. The input is not changed.

`verifyViewGraph()` checks the view graph and returns one `FCT_E109` diagnostic for each problem:

- a `@layout` that names a view that does not exist, or a layout chain that loops back on itself;
- an `<x-…>` component that does not exist;
- a literal `@include('name')` of a view that does not exist;
- a `@renderFragment('name')` of a fragment the view does not define.

It takes `ParsedViewFile` entries, which are parsed with `parseTemplate` from `@factoria-js/template`.

```ts
import { optimizeTemplate, verifyViewGraph } from '@factoria-js/compiler'
import { parseTemplate } from '@factoria-js/template'

const ast = parseTemplate('@layout("base")\n@renderFragment("row")\n')
const graph = verifyViewGraph([{ name: 'users.index', kind: 'view', file: 'resources/views/users/index.tpl.html', source: '', ast }])
// graph: "@layout('base') names a view that does not exist" and
//        "@renderFragment('row') names a fragment this view does not define"
const optimized = optimizeTemplate(ast) // optimized.stats.staticOnly === false (it has a layout)
```

## Routes

`extractRoutes()` reads the route calls of one module's source from its tokens, not at run time. It finds `.get`, `.post`, `.put`, `.patch`, `.delete`, `.head`, `.options` and `.any` calls whose first argument is a literal path that starts with `/`. A `.group(prefix, …)` call or a `.group({ prefix, version }, …)` call adds its prefix to every route inside it. A route under a group whose prefix is not a literal is skipped.

`detectRouteConflicts()` reports each later route that cannot be served together with an earlier one. Two routes conflict when their normalized paths and versions are equal and their methods are equal or either is `ANY`. Each conflict is a `FCT_E098` warning. The router's own checks at boot stay the authority.

```ts
import { detectRouteConflicts, extractRoutes } from '@factoria-js/compiler'

const a = extractRoutes(`router.get('/users/:id', handler)\n`, 'routes/a.ts')
const b = extractRoutes(`router.get('/users/:userId', handler)\n`, 'routes/b.ts')
const warnings = detectRouteConflicts([...a, ...b])
// warnings[0]: FCT_E098 warning, "Route GET /users/:userId conflicts with GET /users/:id at routes/a.ts:1 (parameter names differ: /users/:id)"
```

`canonicalPath()` gives the normalized form: `:id` and `:userId` both become `:*`.

## Schema serializers

The serializer covers the JSON Schema draft 2020-12 subset that `toJsonSchema` in `@factoria-js/validator` produces. It uses no `eval` and no `new Function`.

- `createSchemaSerializer(schema)` returns a function that encodes one value to JSON text. It builds its closures once.
- `compileSchemaSerializer(schema, exportName)` returns the source of a self-contained ES module that exports `exportName(value)`. Write it to disk and load it with `import()`.

```ts
import { createSchemaSerializer } from '@factoria-js/compiler'

const toJson = createSchemaSerializer({ type: 'object', properties: { id: { type: 'integer' } } })
toJson({ id: 7 }) // '{"id":7}'
```

## Manifests

Two JSON files are written.

`dist/manifest.json` (`BuildManifest`, version 1) holds:

- `modules`: each compiled file, keyed by its source path, with its output, `hash`, `bytes` and `imports`;
- `views`: the view count and the static count, present when the project has views;
- `routes`: the extracted static routes, present when at least one is found;
- `buildHash`, a hash of every module and view output;
- `stats`: the counts of compiled and cached modules and views, and the bytes before and after minification.

`dist/views/manifest.json` (`ViewsManifest`, version 1) lists each view and component by name, with its `file`, `hash`, `layout`, `fragments` and `staticOnly`. `@factoria-js/template` reads it in production.

## Cache

Each output is stored once, under its sha256, in `<cacheDir>/blobs/`. The index is `<cacheDir>/compiler-cache.json`. An entry is reused when its input hash matches and every blob it names exists. The input hash covers the source, the options, the minifier id and `FACTORIA_COMPILER_VERSION`.

A cache hit still runs the import check. Unused blobs are removed at the end of each build. `BuildCache`, `hashParts` and `CacheEntry` are exported for tools that want the same store.

## Diagnostics

`CompilerDiagnostic` has a `code`, a `severity` (`error` or `warning`), a `file`, a 1-based `line` and `column`, a `message`, and optionally a `snippet` and a `hint`.

| Code | Severity | Meaning |
| --- | --- | --- |
| `FCT_E098` | error | A relative import names a missing file, a TypeScript file could not be compiled, or the build failed. |
| `FCT_E098` | warning | Two routes conflict (`detectRouteConflicts`). |
| `FCT_E109` | error | A view problem: a template syntax error, a missing `@layout`, a circular layout, an unknown component, a missing literal `@include`, or an unknown `@renderFragment`. |

`createDiagnostic()`, `formatDiagnostic()`, `formatDiagnostics()` and `codeSnippet()` build and print these.

## API

| Export | Purpose |
| --- | --- |
| `compileProject(options)` | Compile a project into `outDir` and write the manifests. |
| `compileSource(source)` | Strip types and rewrite relative `.ts` specifiers. |
| `rewriteRelativeSpecifiers(source)` / `rewriteSpecifier(spec)` | Rewrite `.ts` and `.mts` specifiers. |
| `checkRelativeImports(source, file, root, existing)` | Report missing relative import targets. |
| `tokenize(source)` / `scanModuleSpecifiers(source)` | The lexer: tokens and module specifiers. |
| `optimizeTemplate(ast)` | Fold, prune and coalesce a parsed template. |
| `verifyViewGraph(entries)` | Check layouts, components, includes and fragments. |
| `extractRoutes(source, file)` | Static route entries of one module. |
| `detectRouteConflicts(routes)` | Route conflict warnings. |
| `canonicalPath(path)` | Normalized route path. |
| `createSchemaSerializer(schema)` | Closure-based JSON encoder. |
| `compileSchemaSerializer(schema, name)` | ES module source of a JSON encoder. |
| `BuildCache` / `hashParts` | The content-hash cache store. |
| `createDiagnostic` / `formatDiagnostic(s)` / `codeSnippet` | Diagnostic helpers. |
| `FACTORIA_COMPILER_VERSION` | Compiler version, part of every cache key. |
| `@factoria-js/compiler/contracts` | The manifest and option types, without the implementation. |

## Error codes

| Code | Meaning |
| --- | --- |
| `FCT_E098` | Build failed: an error diagnostic, an invalid `outDir`, or an invalid serializer export name. |
| `FCT_E109` | A view-graph or template problem. |

## Public entry point

`packages/compiler/src/index.ts`

```ts
/** Public API of `@factoria-js/compiler`. */
export * from './contracts.ts'
export * from './diagnostics.ts'
export * from './lexer.ts'
export * from './ir-optimizer.ts'
export * from './cache.ts'
export * from './pipeline.ts'
export { compileSchemaSerializer, createSchemaSerializer } from './serializer.ts'
export type { JsonSchemaNode } from './serializer.ts'
export { detectRouteConflicts, extractRoutes } from './route-aot.ts'
```
