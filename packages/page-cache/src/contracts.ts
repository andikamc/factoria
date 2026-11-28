import type { HttpContext, Logger } from '@factoria-js/core'

/** Options a route can set with `cachePage()`; the plugin takes the same fields as defaults for every route. */
export interface PageCacheRouteOptions {
  /** `false` lets every request through uncached. A plugin-level `false` cannot be switched back on by a route. */
  readonly enabled?: boolean
  /** How long a stored page lives, in ms. Default 3 600 000 (1 hour). */
  readonly ttlMs?: number
  /** Tags of this page. `flushTag(tag)` invalidates every page that carries it. Route tags add to the plugin's. */
  readonly tags?: readonly string[]
  /**
   * Replaces the method, path and query part of the cache key (the method is still kept). The user, the
   * `varyHeaders`, the tags and the invalidation generations are always added, so a custom key cannot
   * mix users up.
   */
  readonly key?: (ctx: HttpContext) => string
  /** Last say before a page is stored, after the built-in rules. Return `false` to skip it. Do not read the body. */
  readonly shouldCache?: (ctx: HttpContext, response: Response) => boolean | Promise<boolean>
  /** Largest body that is stored, in bytes. Default 1 048 576 (1 MiB). Bigger responses pass through uncached. */
  readonly maxBytes?: number
  /**
   * Request headers (e.g. `accept-language`) whose value becomes part of the cache key. A response whose
   * `Vary` names any other header (except `accept-encoding`), or `*`, is never stored.
   */
  readonly varyHeaders?: readonly string[]
}

/** Options of the `pageCache()` plugin. */
export interface PageCacheOptions extends PageCacheRouteOptions {
  /** Name of the `@factoria-js/cache` store to use. Default: the cache's default store. */
  readonly store?: string
  /** Name of the response header that reports `hit` or `miss`, or `false` to send none. Default `x-page-cache`. */
  readonly header?: string | false
  /**
   * Extra response headers to keep, next to `content-type`, `content-language`, `content-disposition`,
   * `etag`, `last-modified`, `cache-control` and `vary`. `set-cookie` and `authorization` are refused.
   */
  readonly headers?: readonly string[]
  /** Concurrent misses of one key wait for the first render instead of all rendering. Default `true`. */
  readonly coalesce?: boolean
  /**
   * How long a body may take to arrive before the response is treated as a stream and left uncached,
   * in ms. The caller never waits longer than this for the decision. Default 200.
   */
  readonly bodyTimeoutMs?: number
  /** Receives a warning when the cache store fails (the request is then served uncached). The plugin passes its own logger. */
  readonly logger?: Logger
}

/** The `'pageCache'` container binding. */
export interface PageCache {
  /** Invalidates every stored page. Old entries are unreachable at once and expire with their TTL. */
  clear(): Promise<void>
  /**
   * Invalidates every stored variant (every query, user and method) of one path. Pass a path
   * (`/posts`) or a URL (`https://example.com/posts?page=2`); only the path is used.
   */
  forget(target: string): Promise<void>
  /** Invalidates every page that was cached with `tag`. */
  flushTag(tag: string): Promise<void>
  /** The middleware body behind `cachePage()`: serves a stored page or renders and stores it. `route` overrides the plugin defaults. */
  handle(ctx: HttpContext, next: () => Promise<Response>, route?: PageCacheRouteOptions): Promise<Response>
}
