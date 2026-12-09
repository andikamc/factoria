# @factoria-js/template

- **Version**: `1.2.0`
- **Directory**: `packages/template`
- **Description**: Factoria template engine: .tpl.html compiled to ES modules, no eval

## README

# @factoria-js/template

Server-side templates (`.tpl.html`) for `@factoria-js/view`. No runtime dependencies.

Each template is **compiled to an ES module** (a JavaScript string written to `storage/views/<hash>.mjs`) and loaded with `import()`.
The framework never uses `eval` or `new Function`, and a template can only read the data it was rendered with.

## Set up

```ts
import { http } from '@factoria-js/http'
import { template } from '@factoria-js/template'
import { view } from '@factoria-js/view'

export const plugins = [http(), view(), template({ viewsDir: 'resources/views', cacheDir: 'storage/views' })]
```

Names map to files: `users.index` → `resources/views/users/index.tpl.html`.
With `app.env === 'local'` a changed source is recompiled on the next render; otherwise compiled modules are kept.

## Precompiled views in production

`fct build` compiles every view ahead of time into `dist/views/` and writes `dist/views/manifest.json` (`ViewsManifest`, version 1). It lists each view and component with its `file`, `hash`, `layout`, `fragments` and `staticOnly`.

Outside watch mode, the plugin reads `<rootDir>/dist/views/manifest.json` when it exists (set another path with `manifestPath`). It then imports the precompiled modules. In that mode the engine never reads `resources/views` and never writes `cacheDir`, so it runs on a read-only file system and in a Node single executable. Without a manifest, the engine compiles views into `cacheDir` on the first render, as before. A view name missing from the manifest is reported as not found; the engine does not fall back to the source.

```ts
import { template } from '@factoria-js/template'

export const plugins = [template({ manifestPath: 'dist/views/manifest.json' })]
```

Watch mode (`watch: true`, the default in `local`) ignores the manifest and compiles from source. A template with no layout, no fragment and only literal text compiles to a constant (`staticOnly`), so it is not run through the renderer.

## Syntax

| Syntax | Result |
|---|---|
| `{{ expr }}` | Value, HTML-escaped (`& < > " ' \``). `null` and `undefined` print nothing |
| `{!! expr !!}` | Value, raw |
| `{{-- comment --}}` | Nothing |
| `@@if` | A literal `@if` |
| `@if(a)` `@elseif(b)` `@else` `@endif` | Conditions |
| `@each(item in items)` … `@empty` … `@endeach` | Loop; `$loop` has `index`, `iteration`, `first`, `last`, `count`, `remaining`, `parent` |
| `@layout('layouts.base')` | Wrap the template in a layout |
| `@section('name')` … `@endsection` | Content for a layout |
| `@yield('name', default)` | Print a section (or the escaped default) |
| `@include('partial', { a: 1 })` | Another template with the current data plus `{ a: 1 }` |
| `<x-card title="Hi" :count="n + 1">…</x-card>` | Component `components/card.tpl.html` |
| `@csrf` | `<input type="hidden" name="_csrf" value="…">` (needs `@factoria-js/security` and its `csrf` middleware on the route) |
| `@formTrap` | Hidden spam-trap fields (needs the `formTrap()` plugin from `@factoria-js/form-trap` and its `formTrap` middleware on the route that receives the form) |
| `@vite('resources/app.ts')` | Asset tags (needs `@factoria-js/vite`) |
| `@inertia`, `@inertiaHead` | Inertia root element and SSR head (used by `@factoria-js/inertia`) |
| `@json(expr)` | JSON for a `<script>` element, not HTML-escaped; `<`, `>`, `&`, U+2028 and U+2029 become JS escapes, `undefined` prints `null` |
| `@fragment('name')` … `@endfragment` | A named part of the template. It prints in place (inline); `@fragment('name', false)` only defines it |
| `@renderFragment('name', { a: 1 })` | Prints a fragment of the same template with the current data plus `{ a: 1 }` (the data is optional) |
| `@cspNonce` | The request's CSP nonce (`ctx.state.cspNonce`), escaped; empty when the request has none |

A fragment is rendered on its own with `view.render('users/index#rows', data)` (see `@factoria-js/view`), or with `engine.renderFragment('users/index', 'rows', data)`.
A `@fragment` must be at the top level of the template, and a name can be defined only once per template.

```html
{{-- resources/views/users/index.tpl.html --}}
<ul>
  @fragment('rows')
    @each(user in users)<li>{{ user.name }}</li>@endeach
  @endfragment
</ul>
<script nonce="@cspNonce">init()</script>
```

Rendering `users/index#rows` prints only the `<li>` list. Its `@each` sees the data of that render call.

`@json` is for the content of a `<script>` element, for example a data island read with `JSON.parse`. Do not use it in an HTML attribute: there, `{{ }}` is the correct form. An unquoted `{{ }}` attribute value (`<a title={{ v }}>`) is emitted wrapped in double quotes, so a value with a space cannot add attributes; quoted values are output as written.

```html
{{-- resources/views/users/index.tpl.html --}}
<script type="application/json" id="users-data">@json(users)</script>
```

```html
{{-- resources/views/layouts/base.tpl.html --}}
<title>@yield('title', 'Factoria')</title>
<main>@yield('content')</main>
```

```html
{{-- resources/views/users/index.tpl.html --}}
@layout('layouts.base')
@section('content')
  <h1>{{ title }}</h1>
  @each(user in users)
    <x-user-card :user="user" />
  @empty
    <p>No users yet.</p>
  @endeach
@endsection
```

A component receives its attributes as variables (`title`, `count`), the default slot as `$slot` and named slots (`<x-slot:footer>`) as `$slots.footer`.
It does not see the data of the page that uses it.

## Expressions

Expressions are a safe subset that is parsed, not evaluated: identifiers, `a.b`, `a[b]`, `a?.b`, calls (`name.toUpperCase()`, `fmt(price)`),
literals (strings, numbers, `true`, `false`, `null`, arrays, objects), `+ - * / %`, comparisons, `&& || ??`, `!`, and `a ? b : c`.
Assignments, `new`, functions, template literals and statements are errors.

Member names `constructor`, `prototype` and `__*` are rejected when the template is compiled, and again at run time for computed keys:

<!-- no-test -->
```ts
import { compileTemplate } from '@factoria-js/template'

// Throws FCT_E109: "views/evil.tpl.html:2: Access to "constructor" is not allowed in templates"
compileTemplate('line one\n{{ constructor.constructor("x")() }}', 'views/evil.tpl.html')
```

Errors are `FCT_E109` and name the file and line.

## Compiler API

For tools and build steps, the package exports the compiler pieces that `fct build` uses:

| Export | Purpose |
|---|---|
| `parseTemplate(source)` | Parse a template to its `Template` tree (`Node` is one node). Throws `TemplateSyntaxError`, which has a `line`. |
| `compileTemplate(source, file)` | Compile a template source to an ES module. |
| `compileTemplateAst(template, file, { staticOnly })` | Compile a parsed (or optimized) template. `staticOnly: false` forces the render module for every template. |
| `COMPILER_VERSION` | The template compiler version (`'3'`), part of every compiled module's cache key. |
| `Expr` | The type of a parsed expression. |
| `CompiledViewEntry`, `ViewsManifest` | The types of the entries in `dist/views/manifest.json`. |

## Render

```ts
import type { Router } from '@factoria-js/http'

export function routes(router: Router): void {
  router.get('/', (ctx) => ctx.view.render('home', { title: 'Home' }))
}
```

Use `createTemplateEngine({ viewsDir, cacheDir, watch })` to render without the plugin (scripts, mail bodies).

```ts
import { createTemplateEngine } from '@factoria-js/template'

const engine = createTemplateEngine({ viewsDir: 'resources/views', cacheDir: 'storage/views' })

export const html = (): Promise<string> => engine.render('home', { title: '<Home>' })
```

## Public entry point

`packages/template/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/template`: `.tpl.html` templates compiled to ES modules.
 */
export { COMPILER_VERSION, compileTemplate, compileTemplateAst } from './codegen.ts'
export type { Expr } from './expression.ts'
export { createTemplateEngine, TEMPLATE_EXTENSION } from './engine.ts'
export type { CompiledViewEntry, TemplateEngine, TemplateEngineOptions, ViewsManifest } from './engine.ts'
export { TemplateSyntaxError } from './lexer.ts'
export { parseTemplate } from './parser.ts'
export type { Node, Template } from './parser.ts'
export { template } from './plugin.ts'
export type { TemplateOptions } from './plugin.ts'
export { escapeHtml, SafeString } from './runtime.ts'
```
