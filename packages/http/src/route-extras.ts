import { createHash } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { IdempotencyOptions, IdempotencyStore, RouteDeprecation } from './contracts.ts'
import { attachRawBody, rawBodyOf } from './response.ts'

// ── Deprecation headers ─────────────────────────────────────────

function toEpochMs(value: Date | Temporal.Instant | string, what: string): number {
  const ms = value instanceof Date ? value.getTime() : value instanceof Temporal.Instant ? value.epochMilliseconds : Date.parse(value)
  if (!Number.isFinite(ms)) throw new FactoriaError('FCT_E048', `The ${what} date "${String(value)}" is not a valid date.`)
  return ms
}

/**
 * Headers for a deprecated route, resolved once at boot:
 * - `Deprecation: @<unix seconds>` (RFC 9745 §2.1, an Item Structured Field date);
 * - `Sunset: <IMF-fixdate>` (RFC 8594);
 * - `Link: <uri>; rel="deprecation"; type="text/html"` (RFC 9745 §3).
 * Throws FCT_E048 when `sunset` is before `at`, so a typo never ships.
 */
export function deprecationHeaders(deprecation: RouteDeprecation, where: string): readonly (readonly [string, string])[] {
  const at = toEpochMs(deprecation.at, `deprecated.at of ${where}`)
  const headers: [string, string][] = [['deprecation', `@${Math.floor(at / 1000)}`]]
  if (deprecation.sunset !== undefined) {
    const sunset = toEpochMs(deprecation.sunset, `deprecated.sunset of ${where}`)
    if (sunset < at) throw new FactoriaError('FCT_E048', `Route ${where}: deprecated.sunset (${new Date(sunset).toISOString()}) is before deprecated.at (${new Date(at).toISOString()}).`)
    headers.push(['sunset', new Date(sunset).toUTCString()])
  }
  if (deprecation.link !== undefined) {
    const link = new URL(deprecation.link)
    headers.push(['link', `<${link.href}>; rel="deprecation"; type="text/html"`])
  }
  return headers
}

/** Adds the headers to a response, appending to an existing `Link`. */
export function applyHeaders(response: Response, headers: readonly (readonly [string, string])[]): Response {
  const out = new Response(response.body, response)
  for (const [name, value] of headers) {
    if (name === 'link' && out.headers.has('link')) out.headers.append('link', value)
    else out.headers.set(name, value)
  }
  const raw = rawBodyOf(response)
  return raw === undefined ? out : attachRawBody(out, raw)
}

// ── Idempotency (@experimental) ──────────────────────────────────

const DAY = 24 * 60 * 60 * 1000
const MAX_KEY = 255

interface StoredResponsePayload {
  readonly status: number
  readonly headers: readonly (readonly [string, string])[]
  /** Base64 of the body bytes. */
  readonly body: string
}

interface StoredDone<V> {
  readonly state: 'done'
  readonly fingerprint: string
  readonly value: V
}

interface InFlight {
  readonly state: 'running'
  readonly fingerprint: string
}

export interface ResolvedIdempotency {
  readonly ttlMs: number
  readonly required: boolean
  readonly store: () => IdempotencyStore
  readonly scope: ((ctx: HttpContext) => string) | undefined
  readonly key: ((ctx: HttpContext) => string | undefined | Promise<string | undefined>) | undefined
}

export function resolveIdempotency(option: boolean | IdempotencyOptions | undefined, fallbackStore: () => IdempotencyStore | undefined, where: string): ResolvedIdempotency | undefined {
  if (option === undefined || option === false) return undefined
  const options: IdempotencyOptions = option === true ? {} : option
  const store = (): IdempotencyStore => {
    const found = options.store ?? fallbackStore()
    if (found === undefined) throw new FactoriaError('FCT_E025', `Route ${where} is idempotent but has no store: pass idempotent: { store }, or add the cache() plugin.`)
    return found
  }
  return { ttlMs: options.ttlMs ?? DAY, required: options.required === true, store, scope: options.scope, key: options.key }
}

function normalizeIdempotencyKey(raw: string): string {
  const key = raw.trim()
  if (key === '' || key.length > MAX_KEY) {
    throw new FactoriaError('FCT_E048', `Idempotency-Key must be 1–${MAX_KEY} characters.`, { status: 400, expose: true })
  }
  return key
}

function buildStoreKey(scope: string, key: string): string {
  return `idempotency:${scope}:${createHash('sha256').update(key).digest('hex')}`
}

async function executeIdempotent<T, S = T>(
  store: IdempotencyStore,
  storeKey: string,
  fingerprint: string,
  ttlMs: number,
  work: () => Promise<T> | T,
  options?: {
    readonly shouldStore?: (result: T) => boolean
    readonly serialize?: (result: T) => Promise<S> | S
  },
): Promise<{ readonly replayed: true; readonly stored: S } | { readonly replayed: false; readonly result: T }> {
  const claimed = await store.add(storeKey, { state: 'running', fingerprint } satisfies InFlight, ttlMs)
  if (!claimed) {
    const existing = (await store.get(storeKey)) as StoredDone<S> | InFlight | undefined
    if (existing !== undefined && existing.fingerprint !== fingerprint) {
      throw new FactoriaError('FCT_E113', 'This Idempotency-Key was already used for a different request.', { expose: true })
    }
    if (existing === undefined || existing.state === 'running') {
      throw new FactoriaError('FCT_E112', 'A request with this Idempotency-Key is still being processed.', { expose: true })
    }
    return { replayed: true, stored: existing.value }
  }

  let result: T
  try {
    result = await work()
  } catch (error) {
    await store.forget(storeKey)
    throw error
  }
  if (options?.shouldStore !== undefined && !options.shouldStore(result)) {
    await store.forget(storeKey)
    return { replayed: false, result }
  }
  const value = options?.serialize !== undefined ? await options.serialize(result) : (result as unknown as S)
  await store.put(storeKey, { state: 'done', fingerprint, value } satisfies StoredDone<S>, ttlMs)
  return { replayed: false, result }
}

/** Options of {@link idempotency}. */
export interface IdempotencyRunnerOptions {
  /** How long a key and its stored result are kept, in ms. Default 24 h. */
  readonly ttlMs?: number
  /** Optional namespace prefix for keys in the store. Default none. */
  readonly scope?: string
}

/** Service-level idempotency runner returned by {@link idempotency}. */
export interface IdempotencyRunner {
  /**
   * Runs `work` once per `(key, fingerprint)`:
   * - first call claims the key, runs `work`, and stores its return value;
   * - repeat with the same `key` and `fingerprint` replays the stored value without calling `work`;
   * - concurrent repeat while `work` is still running throws `FCT_E112` (409);
   * - repeat with the same `key` and a different `fingerprint` throws `FCT_E113` (422);
   * - if `work` throws, the key is released so a retry may run again.
   */
  run<T>(key: string, fingerprint: string, work: () => Promise<T> | T): Promise<T>
}

/**
 * Creates a service-level idempotency runner backed by `store`, reusing the same claim, replay,
 * in-flight conflict (`FCT_E112`), and fingerprint mismatch (`FCT_E113`) rules as HTTP `idempotent`.
 */
export function idempotency(store: IdempotencyStore, options: IdempotencyRunnerOptions = {}): IdempotencyRunner {
  const ttlMs = options.ttlMs ?? DAY
  const scope = options.scope ?? ''
  return {
    async run<T>(key: string, fingerprint: string, work: () => Promise<T> | T): Promise<T> {
      const normalized = normalizeIdempotencyKey(key)
      const storeKey = buildStoreKey(scope, normalized)
      const outcome = await executeIdempotent<T>(store, storeKey, fingerprint, ttlMs, work)
      return outcome.replayed ? outcome.stored : outcome.result
    },
  }
}

/**
 * Runs the handler once per `Idempotency-Key`:
 * - first request: claims the key (atomic `add`), runs, stores status, headers and body;
 * - repeat with the same request: replays the stored response with `Idempotent-Replayed: true`;
 * - repeat while the first is still running: 409 FCT_E112;
 * - same key with a different method, path or body: 422 FCT_E113.
 * 5xx responses are not stored, so the client may retry them with the same key.
 */
export async function runIdempotent(ctx: HttpContext, settings: ResolvedIdempotency, run: () => Promise<Response>): Promise<Response> {
  const rawKey = settings.key !== undefined ? await settings.key(ctx) : (ctx.headers.get('idempotency-key') ?? undefined)
  if (rawKey === undefined || rawKey === null) {
    if (settings.required) {
      throw new FactoriaError(
        'FCT_E048',
        settings.key === undefined ? 'This endpoint requires an Idempotency-Key header.' : 'This endpoint requires an idempotency key.',
        { status: 400, expose: true },
      )
    }
    return run()
  }
  if (typeof rawKey !== 'string') {
    throw new FactoriaError('FCT_E048', `Idempotency-Key must be 1–${MAX_KEY} characters.`, { status: 400, expose: true })
  }
  const key = normalizeIdempotencyKey(rawKey)
  const body = new Uint8Array(await ctx.request.clone().arrayBuffer())
  const fingerprint = createHash('sha256').update(`${ctx.method} ${ctx.url.pathname}${ctx.url.search}\n`).update(body).digest('hex')
  const storeKey = buildStoreKey(settings.scope?.(ctx) ?? '', key)

  const outcome = await executeIdempotent<Response, StoredResponsePayload>(settings.store(), storeKey, fingerprint, settings.ttlMs, run, {
    shouldStore: (response) => response.status < 500,
    serialize: async (response) => {
      const bytes = new Uint8Array(await response.clone().arrayBuffer())
      const headers = [...response.headers].filter(([name]) => name !== 'set-cookie')
      return { status: response.status, headers, body: Buffer.from(bytes).toString('base64') }
    },
  })
  if (!outcome.replayed) return outcome.result
  const replay = new Response(outcome.stored.body === '' ? null : Buffer.from(outcome.stored.body, 'base64'), {
    status: outcome.stored.status,
    headers: outcome.stored.headers as [string, string][],
  })
  replay.headers.set('idempotent-replayed', 'true')
  return replay
}
