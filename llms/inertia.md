# @factoria-js/inertia

- **Version**: `1.1.0`
- **Directory**: `packages/inertia`
- **Description**: Factoria Inertia adapter (protocol v2): ctx.inertia, partial reloads, shared props, SSR hook

## README

# @factoria-js/inertia

The Inertia protocol v2 for Factoria. No runtime dependencies; use it with the official Inertia client (Vue, React or Svelte).

## Set up

```ts
import { http } from '@factoria-js/http'
import { inertia } from '@factoria-js/inertia'
import { template } from '@factoria-js/template'
import { view } from '@factoria-js/view'
import { vite } from '@factoria-js/vite'

export const plugins = [
  http(),
  view(),
  template(),
  vite(),
  inertia({
    rootView: 'app',
    share: (ctx) => ({ path: ctx.url.pathname }),
  }),
]
```

The root view is a template that prints the page element:

```html
{{-- resources/views/app.tpl.html --}}
<!doctype html>
<html>
  <head>@inertiaHead @vite('resources/app.ts')</head>
  <body>@inertia</body>
</html>
```

`@inertia` prints `<div id="app" data-page="{escaped JSON}">`.

## Render a page

```ts
import { defer, optional } from '@factoria-js/inertia'
import type { Router } from '@factoria-js/http'

export function routes(router: Router): void {
  router.get('/users', (ctx) =>
    ctx.inertia.render('Users/Index', {
      users: () => [{ id: 1, name: 'Ann' }],
      roles: optional(() => ['admin']),
      stats: defer(() => ({ total: 1 }), 'sidebar'),
    }),
  )
  router.put('/users/:id', (ctx) => ctx.inertia.redirect('/users'))
}
```

| Request | Response |
|---|---|
| Browser visit | HTML: the root view with `data-page` |
| `X-Inertia: true` | JSON `{ component, props, url, version }`, `X-Inertia: true`, `Vary: X-Inertia` |
| `X-Inertia` GET with another `X-Inertia-Version` | `409` with `X-Inertia-Location` (the client reloads the page) |
| Partial reload (`X-Inertia-Partial-Component` + `X-Inertia-Partial-Data` / `-Except`) | Only the requested props (and `always` props) |
| Redirect after PUT / PATCH / DELETE | `303` instead of `302` |

Props can be plain values, functions (called when needed, may be async), `optional(fn)` (only on a partial reload that names it),
`always(value)` (on every visit) and `defer(fn, group)` (loaded by the client right after the first render).
Share data with every page through the `share` option or `ctx.inertia.share(key, value)`.
`ctx.inertia.location(url)` sends the client to an external URL (`409` + `X-Inertia-Location`).

The asset version is a hash of the Vite manifest when `@factoria-js/vite` is installed; set `version` (a string or a function) to use your own.

## Server-side rendering

<!-- no-test -->
```ts
import { inertia } from '@factoria-js/inertia'

inertia({
  // Called for the first visit only. Run your SSR bundle (e.g. a Vite SSR build) and return its head and body.
  ssr: async (page) => {
    const { render } = await import('./ssr-bundle.js')
    return render(page) // { head, body }
  },
})
```

The `head` is printed by `@inertiaHead` and the `body` is placed inside the root element.

## Public entry point

`packages/inertia/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/inertia`: the Inertia protocol v2 for Factoria HTTP handlers.
 */
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/http'
import type {} from '@factoria-js/view'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { inertia } from './plugin.ts'
export { always, defer, optional } from './props.ts'
```
