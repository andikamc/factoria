import { FactoriaError } from '@factoria-js/core'
import type { HttpContext, Logger } from '@factoria-js/core'
import type { CacheStore } from '@factoria-js/cache'
import { fromStoredPage, isStoredPage, readBody, toStoredPage, waitFor } from './entry.ts'
import type { StoredPage } from './entry.ts'
import { ALL_GENERATION, bumpGeneration, entryKey, pathGeneration, readGeneration, tagGeneration } from './keys.ts'
import { DEFAULT_KEPT_HEADERS, FORBIDDEN_KEPT_HEADERS, forbidsStoring, isEventStream } from './rules.ts'
import type { PageCache, PageCacheOptions, PageCacheRouteOptions } from './contracts.ts'

const DEFAULT_TTL_MS = 3_600_000
const DEFAULT_MAX_BYTES = 1_048_576
const DEFAULT_BODY_TIMEOUT_MS = 200
const COALESCE_WAIT_MS = 10_000

interface Settings {
  readonly enabled: boolean
  readonly ttlMs: number
  readonly tags: readonly string[]
  readonly key: PageCacheRouteOptions['key']
  readonly shouldCache: PageCacheRouteOptions['shouldCache']
  readonly maxBytes: number
  readonly vary: readonly string[]
}

/** What the `auth` plugin puts on `ctx.auth`, as far as this package reads it (no dependency on `@factoria-js/auth`). */
interface AuthLike {
  readonly user?: { readonly id?: unknown }
  readonly guard?: unknown
  readonly impersonator?: { readonly id?: unknown }
}

/** In-flight renders per store object and key: concurrent misses in one process wait for the first one. */
const inflight = new WeakMap<CacheStore, Map<string, Promise<StoredPage | undefined>>>()

const isId = (value: unknown): value is string | number => typeof value === 'string' || typeof value === 'number'

/**
 * Who the request acts as. `undefined` is an anonymous request. `null` means a `ctx.auth` exists but
 * cannot be turned into an id: such a request is never cached, because any shared key could mix users up.
 * Reading `ctx.auth` throws when no `auth` middleware has run yet, which is anonymous.
 */
function identityOf(ctx: HttpContext): string | undefined | null {
  let auth: AuthLike | undefined
  try {
    auth = (ctx as unknown as { readonly auth?: AuthLike }).auth
  } catch {
    return undefined
  }
  if (auth === undefined || auth === null) return undefined
  const id = auth.user?.id
  if (!isId(id)) return null
  const actor = auth.impersonator?.id
  if (actor !== undefined && !isId(actor)) return null
  return JSON.stringify([typeof auth.guard === 'string' ? auth.guard : '', typeof id, String(id), actor === undefined ? '' : String(actor)])
}

const comparePairs = (a: readonly [string, string], b: readonly [string, string]): number => {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1
  return 0
}

function settingsFor(base: PageCacheOptions, route: PageCacheRouteOptions): Settings {
  return {
    enabled: base.enabled !== false && route.enabled !== false,
    ttlMs: route.ttlMs ?? base.ttlMs ?? DEFAULT_TTL_MS,
    tags: [...new Set([...(base.tags ?? []), ...(route.tags ?? [])])].toSorted(),
    key: route.key ?? base.key,
    shouldCache: route.shouldCache ?? base.shouldCache,
    maxBytes: route.maxBytes ?? base.maxBytes ?? DEFAULT_MAX_BYTES,
    vary: (route.varyHeaders ?? base.varyHeaders ?? []).map((name) => name.toLowerCase()).toSorted(),
  }
}

/** The path a `forget()` target means: a path as is, or the path of a URL. Query and hash are dropped. */
function pathOf(target: string): string {
  return new URL(target, 'http://page-cache.invalid').pathname
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function keyOf(store: CacheStore, ctx: HttpContext, settings: Settings, user: string | undefined): Promise<string> {
  const url = ctx.url
  const generations = await Promise.all([readGeneration(store, ALL_GENERATION), readGeneration(store, pathGeneration(url.pathname)), ...settings.tags.map((tag) => readGeneration(store, tagGeneration(tag)))])
  const custom = settings.key?.(ctx)
  const shape = custom === undefined ? [url.pathname, [...url.searchParams].toSorted(comparePairs)] : custom
  const vary = settings.vary.map((name) => [name, ctx.headers.get(name)])
  return entryKey([ctx.method, url.host, shape, user ?? null, vary, settings.tags, generations])
}

async function storable(ctx: HttpContext, response: Response, settings: Settings, user: string | undefined): Promise<boolean> {
  if (response.status !== 200 || isEventStream(response.headers)) return false
  if (forbidsStoring(response.headers, new Set(settings.vary))) return false
  const declared = Number(response.headers.get('content-length'))
  if (response.headers.has('content-length') && (!Number.isFinite(declared) || declared > settings.maxBytes)) return false
  // The caller may have changed during the request (a route that runs `auth` after this middleware): the key
  // was built for the old identity, so the page must not be stored under it.
  if (identityOf(ctx) !== user) return false
  return (await settings.shouldCache?.(ctx, response)) !== false
}

async function lookup(store: CacheStore, key: string): Promise<StoredPage | undefined> {
  const value = await store.get<unknown>(key)
  return isStoredPage(value) ? value : undefined
}

function invalid(message: string): never {
  throw new FactoriaError('FCT_E024', `[@factoria-js/page-cache] Invalid options: ${message}`)
}

function assertPositive(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 1)) invalid(`${name} must be a positive integer.`)
}

/** Throws FCT_E024 for options that cannot work. The plugin calls it at configuration time. */
export function assertPageCacheOptions(options: PageCacheOptions): void {
  assertPositive(options.ttlMs, 'ttlMs')
  assertPositive(options.maxBytes, 'maxBytes')
  if (options.bodyTimeoutMs !== undefined && (!Number.isInteger(options.bodyTimeoutMs) || options.bodyTimeoutMs < 0)) invalid('bodyTimeoutMs must be a non-negative integer.')
  for (const name of options.headers ?? []) {
    if (FORBIDDEN_KEPT_HEADERS.includes(name.toLowerCase())) invalid(`the header "${name}" can never be stored.`)
  }
  for (const tag of options.tags ?? []) {
    if (typeof tag !== 'string' || tag === '') invalid('tags must be non-empty strings.')
  }
  if (options.header !== undefined && options.header !== false && options.header.trim() === '') invalid('header must be a header name or false.')
}

/** Throws FCT_E024 for route options (the same rules as the plugin's, minus the plugin-only fields). */
export function assertRouteOptions(options: PageCacheRouteOptions): void {
  assertPageCacheOptions(options)
}

/**
 * Builds the `pageCache` service. `resolveStore` is called per use, so the cache plugin may boot later
 * than this one. A cache store that fails never fails a request: the page is then served uncached.
 */
export function createPageCache(resolveStore: () => CacheStore, options: PageCacheOptions = {}, fallbackLogger?: Logger): PageCache {
  assertPageCacheOptions(options)
  const logger = options.logger ?? fallbackLogger
  const kept = new Set([...DEFAULT_KEPT_HEADERS, ...(options.headers ?? []).map((name) => name.toLowerCase())])
  const headerName = options.header === false ? undefined : (options.header ?? 'x-page-cache')
  const bodyTimeoutMs = options.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS
  const coalesce = options.coalesce !== false
  const marker = (state: 'hit' | 'miss'): readonly [string, string] | undefined => (headerName === undefined ? undefined : [headerName, state])

  const warn = (message: string, error: unknown): void => {
    logger?.warn(`page-cache: ${message}`, { error: error instanceof Error ? error.message : String(error) })
  }

  /** Renders through `next` and stores the result when every rule allows it. */
  async function render(ctx: HttpContext, next: () => Promise<Response>, settings: Settings, user: string | undefined, store: CacheStore, key: string): Promise<{ readonly response: Response; readonly page: StoredPage | undefined }> {
    const response = await next()
    if (!(await storable(ctx, response, settings, user))) return { response, page: undefined }
    const init = { status: response.status, statusText: response.statusText, headers: new Headers(response.headers) }
    if (response.body === null) return finish(new Uint8Array(), response, init, settings, store, key)
    const read = await readBody(response.body, settings.maxBytes, bodyTimeoutMs)
    if ('rest' in read) return { response: new Response(read.rest, init), page: undefined }
    return finish(read.bytes, response, init, settings, store, key)
  }

  async function finish(bytes: Uint8Array, response: Response, init: ResponseInit & { readonly headers: Headers }, settings: Settings, store: CacheStore, key: string) {
    const page = toStoredPage(response.status, response.headers, kept, bytes)
    try {
      await store.put(key, page, settings.ttlMs)
    } catch (error) {
      warn('could not store a page', error)
      return { response: new Response(bytes.byteLength === 0 ? null : bytes, init), page: undefined }
    }
    const mark = marker('miss')
    if (mark !== undefined) init.headers.set(mark[0], mark[1])
    return { response: new Response(bytes.byteLength === 0 ? null : bytes, init), page }
  }

  async function handle(ctx: HttpContext, next: () => Promise<Response>, route: PageCacheRouteOptions = {}): Promise<Response> {
    const settings = settingsFor(options, route)
    if (!settings.enabled || (ctx.method !== 'GET' && ctx.method !== 'HEAD')) return next()
    const user = identityOf(ctx)
    // An unidentifiable caller, or credentials that no resolved user explains, must never share a page.
    if (user === null || (user === undefined && ctx.headers.has('authorization'))) return next()

    let store: CacheStore
    let key: string
    let hit: StoredPage | undefined
    try {
      store = resolveStore()
      key = await keyOf(store, ctx, settings, user)
      hit = await lookup(store, key)
    } catch (error) {
      warn('the cache store failed; serving uncached', error)
      return next()
    }
    if (hit !== undefined) return fromStoredPage(hit, marker('hit'))

    if (!coalesce) return (await render(ctx, next, settings, user, store, key)).response
    let table = inflight.get(store)
    if (table === undefined) {
      table = new Map()
      inflight.set(store, table)
    }
    const running = table.get(key)
    if (running !== undefined) {
      // Share the leader's page only when it was stored; anything else (cookies, private, errors) is rendered here.
      const shared = await waitFor(running.catch(() => undefined), COALESCE_WAIT_MS)
      return shared === undefined ? (await render(ctx, next, settings, user, store, key)).response : fromStoredPage(shared, marker('hit'))
    }
    const flight = deferred<StoredPage | undefined>()
    table.set(key, flight.promise)
    try {
      const rendered = await render(ctx, next, settings, user, store, key)
      flight.resolve(rendered.page)
      return rendered.response
    } catch (error) {
      flight.resolve(undefined)
      throw error
    } finally {
      if (table.get(key) === flight.promise) table.delete(key)
    }
  }

  return {
    handle,
    clear: () => bumpGeneration(resolveStore(), ALL_GENERATION),
    forget: (target) => bumpGeneration(resolveStore(), pathGeneration(pathOf(target))),
    flushTag: (tag) => bumpGeneration(resolveStore(), tagGeneration(tag)),
  }
}
