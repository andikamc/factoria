# @factoria-js/view

- **Version**: `1.2.0`
- **Directory**: `packages/view`
- **Description**: Factoria view layer: the ViewEngine contract, engine registry and ctx.view

## README

# @factoria-js/view

The view contract: one `ViewEngine` interface, an engine registry and `ctx.view`. No runtime dependencies.

| Engine | Package |
|---|---|
| `.tpl.html` templates | `@factoria-js/template` |
| Vue server rendering | `@factoria-js/vue` |
| Inertia root view | `@factoria-js/inertia` (renders through the template engine) |

## Set up

Install `view()` first, then an engine plugin.

```ts
import { http } from '@factoria-js/http'
import { template } from '@factoria-js/template'
import { view } from '@factoria-js/view'

export const plugins = [http(), view(), template()]
```

`view({ engine: 'vue' })` picks the active engine when several are installed. Without it, the first engine registered is used.

`view({ helpers })` adds app-wide values to every render, such as a formatter a template calls as `@money(price)`. Data given to `render()` and `ctx.view.share()` override a helper of the same name. The names `vite`, `csrfToken`, `assetVersion` and `formTrap` belong to the built-in services and are refused at setup with `FCT_E024`.

```ts
import { http } from '@factoria-js/http'
import { view } from '@factoria-js/view'

export const plugins = [http(), view({ helpers: { money: (cents: number) => (cents / 100).toFixed(2) } })]
```

## Render from a handler

```ts
import type { Router } from '@factoria-js/http'

export function routes(router: Router): void {
  router.get('/users', async (ctx) => {
    ctx.view.share('appName', 'Factoria')
    return ctx.view.render('users.index', { title: 'Users' }, { status: 200 })
  })
}
```

- `ctx.view.render(name, data, init?)` returns a `Response` with `content-type: text/html; charset=utf-8`.
- `ctx.view.render('users.index#rows', data)` renders one fragment of a view (`@fragment('rows')` in a template). An engine without fragments answers `FCT_E109`.
- Templates read the request's CSP nonce with `@cspNonce`; the engine receives the request as `ctx.http`, so `ctx.state.cspNonce` set by your middleware reaches the template and the `@vite` tags.
- `ctx.view.share(key, value)` adds data for this request only. Data given to `render` wins over shared data.
- Every render is published on the `factoria:view.render` tracing channel.
- Rendering without an installed engine, or with an unknown one, is `FCT_E109`.

## Write an engine

```ts
import type { ViewEngine } from '@factoria-js/view'

export const upper: ViewEngine = {
  async render(name, data) {
    return `${name}: ${JSON.stringify(data)}`.toUpperCase()
  },
}
```

Register it from a plugin with `container.make('view.registry').register('upper', upper)`.
The `render` third argument carries the request (`ctx.http`) so an engine can read the CSRF token.

<!-- no-test -->
```ts
import { definePlugin } from '@factoria-js/core'
import { upper } from './upper.ts'

export const upperPlugin = definePlugin({
  name: 'upper-engine',
  requires: { plugins: ['@factoria-js/view'] },
  boot: ({ container }) => container.make('view.registry').register('upper', upper),
})
```

## Public entry point

`packages/view/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/view`: the `ViewEngine` contract, an engine registry and the
 * `ctx.view` API. `@factoria-js/template`, `@factoria-js/vue` and `@factoria-js/inertia` plug into it.
 */
export type * from './contracts.ts'
export { createViewContext, createViewRegistry } from './registry.ts'
export { view } from './plugin.ts'
export type { ViewOptions } from './plugin.ts'
```
