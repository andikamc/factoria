# @factoria-js/template

- **Version**: `1.0.1`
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

`@json` is for the content of a `<script>` element, for example a data island read with `JSON.parse`. Do not use it in an HTML attribute: there, `{{ }}` is the correct form.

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
export { compileTemplate } from './codegen.ts'
export { createTemplateEngine, TEMPLATE_EXTENSION } from './engine.ts'
export type { TemplateEngine, TemplateEngineOptions } from './engine.ts'
export { template } from './plugin.ts'
export type { TemplateOptions } from './plugin.ts'
export { escapeHtml, SafeString } from './runtime.ts'
```
