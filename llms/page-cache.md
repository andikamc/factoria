# @factoria-js/page-cache

- **Version**: `1.0.0`
- **Directory**: `packages/page-cache`
- **Description**: Factoria page cache: full-response caching for GET and HEAD routes, per user, with tag invalidation (inspired by spatie/laravel-responsecache)

## README

# @factoria-js/page-cache

Caches whole responses of `GET` and `HEAD` routes on `@factoria-js/cache`, so a busy page is rendered once and
replayed from the cache. The cache is **per user**, and anything that could be personal is never stored.

No runtime dependencies beyond `@factoria-js/cache`. Works on every HTTP driver (node, Fastify, Hono).

```ts
import { cache, defineCacheConfig, memoryStore } from '@factoria-js/cache'
import { http } from '@factoria-js/http'
import { pageCache } from '@factoria-js/page-cache'

export const plugins = [
  http(),
  cache(defineCacheConfig({ default: 'main', stores: { main: memoryStore() } })),
  pageCache({ ttlMs: 60_000 }),
]
```

The plugin requires `@factoria-js/cache`, binds the `pageCache` service and registers the named middleware
`pageCache`. Put it on the routes to cache. After `auth`, so the page is keyed to the signed-in user:

```ts
import { get } from '@factoria-js/http'

export const posts = get('/posts', { use: ['pageCache'] }, () => ({ posts: [] }))
```

A response carries `x-page-cache: miss` when it was rendered and stored, and `x-page-cache: hit` when it
came from the cache. A response that was not stored carries neither.

## Per route: TTL and tags

`cachePage()` is the same middleware with settings of its own, used directly in `use: [...]`. It takes every
route option, and what it leaves out comes from the plugin.

```ts
import { cachePage } from '@factoria-js/page-cache'
import { get } from '@factoria-js/http'

export const post = get('/posts/:id', { use: [cachePage({ ttlMs: 5 * 60_000, tags: ['posts'] })] }, (ctx) => ({ id: ctx.params.id }))
```

## Clearing

The `pageCache` service is bound in the container:

```ts
import type { Application } from '@factoria-js/core'
import type { PageCache } from '@factoria-js/page-cache'

export async function afterPostSaved(app: Application) {
  const pages: PageCache = app.container.make('pageCache')
  await pages.flushTag('posts') // every page cached with the tag `posts`
  await pages.forget('/posts') // every variant of one path (any query, any user); a full URL works too
  await pages.clear() // everything
}
```

Tags, `forget` and `clear` work with **generation counters** stored in the cache. A page's key contains the
current generation of the global counter, of its path and of each of its tags; bumping a counter makes
the old keys unreachable at once, and the old entries expire with their TTL. No keys are ever scanned, so
it works the same on the memory, database and failover stores.

## What is never cached

- Anything but a `200` response to `GET` or `HEAD`.
- A response with `Set-Cookie`.
- A response whose `Cache-Control` has `private`, `no-store` or `no-cache`.
- A response whose `Vary` names a request header that is not in `varyHeaders`, or `*`.
- A streaming body, an event stream (`text/event-stream`), a body that is still arriving after
  `bodyTimeoutMs`, or a body larger than `maxBytes` (default 1 MiB). The client still gets it whole.
- A request with an `Authorization` header when no user was resolved by `ctx.auth`: the credential
  decides the content, but it is not in the key, so the page is neither stored nor served from the cache.
- A request whose `ctx.auth` has no usable user id, and a page whose caller changed while it rendered.
- Whatever `shouldCache(ctx, response)` rejects.

The key always holds method, host, path, sorted query and the signed-in user (id, type, guard and the real
user while impersonating). Even a custom `key` cannot drop the user. If the cache store fails, the request
is served uncached.

Only `content-type`, `content-language`, `content-disposition`, `etag`, `last-modified`, `cache-control`
and `vary` are stored and replayed, plus what `headers` adds. Request-specific headers (request ids,
security headers) are added by the kernel to every response as usual.

## Options

| Option           | Default           | Meaning                                                                                              |
| ---------------- | ----------------- | ---------------------------------------------------------------------------------------------------- |
| `enabled`        | `true`            | `false` turns caching off (a route cannot turn it back on).                                          |
| `ttlMs`          | `3_600_000`       | Lifetime of a stored page. A route's `ttlMs` wins.                                                   |
| `tags`           | none              | Tags for every page. Route tags are added.                                                           |
| `store`          | cache default     | Name of the `@factoria-js/cache` store.                                                                  |
| `key`            | path + query      | `(ctx) => string` for the method-independent part of the key. The user is always added.             |
| `shouldCache`    | none              | `(ctx, response) => boolean` last say before a page is stored.                                       |
| `maxBytes`       | `1_048_576`       | Largest body stored.                                                                                 |
| `varyHeaders`    | none              | Request headers that become part of the key (e.g. `accept-language`).                                |
| `header`         | `'x-page-cache'`  | Name of the hit or miss header, or `false` for none.                                                 |
| `headers`        | none              | Extra response headers to keep. `set-cookie` and `authorization` are refused.                        |
| `coalesce`       | `true`            | Concurrent misses of one key wait for the first render.                                              |
| `bodyTimeoutMs`  | `200`             | A body slower than this counts as a stream and is not stored.                                        |

Invalid options throw `FCT_E024` when the plugin or `cachePage()` is created.

## Notes

- Coalescing is per process. Several processes may each render a page once after a miss.
- `HEAD` is cached as a request of its own; it is stored only when a route answers it.
- Pages are stored as JSON (base64 body), so the memory, database and failover stores all work.
- Order matters: `use: ['auth', 'pageCache']` keys the page to the user. With `use: ['pageCache', 'auth']` the
  user is unknown when the key is built, so a page for a signed-in user is not stored.

## Credit

The idea and the shape of this package are inspired by
[spatie/laravel-responsecache](https://github.com/spatie/laravel-responsecache) by [Spatie](https://spatie.be),
the response cache for Laravel (MIT licence). `@factoria-js/page-cache` is a separate implementation written for
Factoria: no code was copied.

## Public entry point

`packages/page-cache/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/page-cache`: full-response caching for GET and HEAD routes on `@factoria-js/cache`,
 * per user, with tag invalidation. Inspired by spatie/laravel-responsecache
 * (https://github.com/spatie/laravel-responsecache).
 */
// Type-only and erased on emit: the module augmentations of these packages (container bindings, `ctx.auth`) must be
// reachable when this package is built on its own (see @factoria-js/security's index for the full reason).
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/cache'
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { cachePage } from './middleware.ts'
export { createPageCache } from './page-cache.ts'
export { pageCache } from './plugin.ts'
```
