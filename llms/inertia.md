# @factoria-js/inertia

- **Version**: `1.2.0`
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
| `encryptHistory` / `clearHistory` set (see below) | the page object carries `encryptHistory` / `clearHistory` |
| `merge()`, `deepMerge()`, `scroll()` on a partial reload | `mergeProps`, `prependProps`, `deepMergeProps`, `matchPropsOn`, `scrollProps` |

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

## Merge props and infinite scroll

Inertia overwrites a prop on every reload. `merge()` and `deepMerge()` make a partial reload add the new data to the
client's copy instead; `scroll()` does the same for a paginated value and adds the `scrollProps` metadata that the
`<InfiniteScroll>` component reads. A full visit always replaces the props, as the protocol says.

<!-- no-test -->
```ts
import { deepMerge, merge, scroll } from '@factoria-js/inertia'
import type { Router } from '@factoria-js/http'

export function routes(router: Router): void {
  router.get('/posts', (ctx) => {
    const page = Number(ctx.url.searchParams.get('page') ?? '1')
    return ctx.inertia.render('Posts/Index', {
      posts: scroll(() => ({ data: [], page, lastPage: 1 })), // offset page
      feed: merge(['new'], { prepend: true }), // added to the front of the client's copy
      chat: deepMerge({ messages: [] }, { matchOn: 'messages.id' }), // nested items matched by id
    })
  })
}
```

- `merge(value)` appends at the root. `merge(value, { append: 'data' })` appends to a nested path, and `append` takes a list of paths. `merge(value, { prepend: true })` prepends at the root; `prepend` also takes a path or a list.
- `matchOn: 'id'` on `merge()` replaces an existing item that has the same `id` instead of adding a duplicate (`matchPropsOn`).
- `deepMerge(value, { matchOn })` deep-merges the whole value (`deepMergeProps`). `matchOn` is a dotted path relative to the prop.
- `scroll(paginator, { pageName })` takes an offset page (`page`, `lastPage`, as `paginate()` of `@factoria-js/database` returns) or a cursor page (`next`, as `cursorPaginate()` returns), or a function returning one. Its `data` is appended (`mergeProps: ['<prop>.data']`).
  - Offset pages: `currentPage` is `page`; `previousPage` is `page - 1` or `null` on the first page; `nextPage` is `page + 1` or `null` on the last page.
  - Cursor pages: `previousPage` and `currentPage` are `null` (a cursor has no previous value or page number) and `nextPage` is the cursor of the next page, or `null` on the last page.
  - `reset` is not sent: the client sets it from its own `reset` visit option.

The protocol names these fields: `mergeProps`, `prependProps`, `deepMergeProps`, `matchPropsOn` and `scrollProps`
(`{ pageName, previousPage, nextPage, currentPage }`), see [the protocol](https://inertiajs.com/docs/v2/core-concepts/the-protocol),
[merging props](https://inertiajs.com/docs/v3/data-props/merging-props) and [infinite scroll](https://inertiajs.com/docs/v3/data-props/infinite-scroll).
The field names match the official client types in [`packages/core/src/types.ts`](https://github.com/inertiajs/inertia/blob/master/packages/core/src/types.ts)
and the Laravel adapter's [`ScrollProp`](https://github.com/inertiajs/inertia-laravel/blob/master/src/ScrollProp.php).

## History encryption and clearing

Encrypted history keeps a logged-in user's pages unreadable through the browser's back button after they log out
(see [history encryption](https://inertiajs.com/docs/v3/security/history-encryption); it needs a secure origin, HTTPS).
The page object carries `encryptHistory` and `clearHistory`, which are protocol fields (see the protocol link above).

```ts
import { inertia } from '@factoria-js/inertia'

// Encrypt every page's history by default. This is a package option, not a protocol field.
inertia({ encryptHistory: true })
```

```ts
import type { Router } from '@factoria-js/http'

export function routes(router: Router): void {
  // A response overrides the plugin default: `false` opts this page out, `true` opts it in.
  router.get('/public', (ctx) => ctx.inertia.render('Public/Index', {}, { encryptHistory: false }))
  // Send this on the response right after logout, so the client clears the history it stored.
  router.post('/logout', (ctx) => ctx.inertia.render('Login', {}, { clearHistory: true }))
}
```

The package has no session dependency, so it does not detect logout by itself: apps pass `clearHistory: true` on the response that follows logout.

Decisions the package makes (the protocol leaves them open): the `encryptHistory` plugin default is `false`, so pages
are unchanged unless you opt in; `encryptHistory` and `clearHistory` are sent only when set; merge entries are sent
only on partial reloads; `scroll()` appends under `data`.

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
export { always, defer, deepMerge, merge, optional, scroll } from './props.ts'
export type { CursorPage, DeepMergeOptions, MergeOptions, OffsetPage, ScrollablePage, ScrollOptions } from './props.ts'
```
