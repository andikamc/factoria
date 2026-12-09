import type { HttpContext, Logger } from '@factoria-js/core'
import type { CacheStore } from '@factoria-js/cache/contracts'

/**
 * Public types of `@factoria-js/security`: CSRF, CORS and rate limiting.
 * Locked once written: change them only with an ADR.
 */

/** Options of {@link csrf}. */
export interface CsrfOptions {
  /**
   * `'enforce'` (default) rejects with FCT_E091 (403). `'log'` lets the request through and records
   * the rejection with `logger.warn`, for a safe roll-out.
   */
  readonly mode?: 'enforce' | 'log'
  /** JSON API: reject a `POST` with a simple content type (`text/plain`, urlencoded, multipart). */
  readonly api?: boolean
  /** Other origins that may send state-changing requests (e.g. a separate front-end). Exact match. */
  readonly allowOrigins?: readonly string[]
  /**
   * Origins that count as this server's own origin. Use behind a TLS-terminating proxy, where
   * `ctx.url.origin` is `http://…` but browsers send `https://…`.
   */
  readonly trustedOrigins?: readonly string[]
  /**
   * HMAC key for form tokens. When omitted a random key is made per process: tokens then stop
   * working after a restart and across several instances, so set it in production.
   */
  readonly secret?: string
  /** Receives log-mode rejections. The `security()` plugin passes its own logger. */
  readonly logger?: Logger
}

/** Options of {@link cors}. */
export interface CorsOptions {
  /** Exact origins, e.g. `https://app.example.com`. `'*'` allows any origin but not with `credentials`. */
  readonly origins: readonly string[]
  /** Default `GET, HEAD, PUT, PATCH, POST, DELETE`. */
  readonly methods?: readonly string[]
  /** Request headers a preflight may ask for. Default: whatever the preflight asked for. */
  readonly allowHeaders?: readonly string[]
  /** Response headers scripts may read. */
  readonly exposeHeaders?: readonly string[]
  /** Send `Access-Control-Allow-Credentials: true`. Not allowed together with `origins: ['*']`. */
  readonly credentials?: boolean
  /** Preflight cache time in seconds. Default 600. */
  readonly maxAge?: number
  /**
   * Bare host suffixes whose subdomains (and the suffix itself) are also allowed, e.g. `'factoria.id'` allows
   * `https://factoria.id` and `https://app.factoria.id`. Only `https:` origins match, the `Origin` must equal its
   * `URL.origin` exactly (no path, trailing slash or credentials, lower-case host); suffixes may be written in any case. Matched origins
   * are echoed, never `*`. Each entry must have no scheme, `/`, `*`, whitespace or leading dot, else FCT_E024.
   */
  readonly originSuffixes?: readonly string[]
  /**
   * Answer preflights only for these exact pathnames (`ctx.url.pathname`). Applies to {@link corsPreflight}, which
   * the `security()` plugin runs before routing; without `url` it answers nothing. The {@link cors} middleware
   * ignores it, because that middleware is already attached per route.
   */
  readonly paths?: readonly string[]
  /**
   * Answer a preflight only when its `Access-Control-Request-Method` (case-insensitive) is in `methods`, or in the
   * default list. Other preflights get no answer and no `Access-Control-*` header, so routing answers as usual
   * (404 or 405). Default `false`.
   */
  readonly rejectUnlistedMethods?: boolean
  /**
   * Also add the CORS headers to error responses (status 400 and up), such as a 401 thrown by a guard
   * before the `cors` middleware could add them. Applies through an `http:response` filter that the
   * `security()` plugin registers. Preflights, responses below 400 and responses that already carry
   * `Access-Control-Allow-Origin` are left alone. Honours `origins`, `originSuffixes`, `paths`,
   * `rejectUnlistedMethods`, `exposeHeaders` and `credentials`. Default `false`.
   */
  readonly applyOnError?: boolean
}

/** Options of {@link rateLimit}. */
export interface RateLimitOptions {
  /** Requests allowed per window and key. */
  readonly limit: number
  /** Window length in ms. Windows are fixed and aligned to the clock. */
  readonly windowMs: number
  /** Separates the counters of different limits. Default `'default'`. */
  readonly name?: string
  /**
   * The counter key. Default: `ctx.clientIp`, the socket peer, or the first `X-Forwarded-For` hop
   * only when the server's `trustProxy` trusts that peer (configure it on `http()`, not here).
   */
  readonly key?: (ctx: HttpContext) => string
  /** The counter store, or a function returning it (resolve `container.make('cache')` lazily). */
  readonly cache?: CacheStore | (() => CacheStore)
  /** Name of the cache store in the manager; used by the `security()` plugin. Default store when omitted. */
  readonly store?: string
  /**
   * Send `RateLimit` and `RateLimit-Policy` headers.
   * @experimental The IETF draft these follow (draft-ietf-httpapi-ratelimit-headers) may still change.
   */
  readonly experimentalHeaders?: boolean
  /** Receives cache failures (the limiter fails open). */
  readonly logger?: Logger
}

/** Options of {@link attemptLimiter}. */
export interface AttemptLimiterOptions {
  /** Failed attempts allowed per window and key. The key is blocked once this many have failed. */
  readonly limit: number
  /** Window length in ms. */
  readonly windowMs: number
  /** Separates the counters of different limiters. */
  readonly name: string
  /** The counter store, or a function returning it (resolve `container.make('cache')` lazily). */
  readonly cache: CacheStore | (() => CacheStore)
  /**
   * How the failure window is aligned:
   * - `'fixed'` (default): clock-aligned windows (`Math.floor(now / windowMs)`).
   * - `'first-failure'`: starts at the first failed attempt and lasts `windowMs`.
   */
  readonly windowMode?: 'fixed' | 'first-failure'
}

/** Options of {@link assertTypedConfirmation}. */
export interface TypedConfirmationOptions {
  /** Custom error message used in the thrown FCT_E042 error when the confirmation phrase does not match. */
  readonly message?: string
}

/** The state of one key in its current window. */
export interface AttemptStatus {
  /** True once `limit` failed attempts were counted in this window. */
  readonly blocked: boolean
  /** Failed attempts still allowed in this window; 0 when blocked. */
  readonly remaining: number
  /** Milliseconds until the window resets while blocked; 0 otherwise. */
  readonly retryAfterMs: number
}

/** Counts failed attempts per key (an e-mail, a user id) and blocks a key once it has failed too often. */
export interface AttemptLimiter {
  /** Reports the state of `key` without counting anything. */
  check(key: string): Promise<AttemptStatus>
  /** Counts one failed attempt for `key` and reports the state after it. */
  fail(key: string): Promise<AttemptStatus>
  /** Forgets `key`, e.g. after a successful sign-in. */
  clear(key: string): Promise<void>
}

/** Options of the `security()` plugin. Each part is optional. */
export interface SecurityOptions {
  /** CSRF guard defaults for the named `csrf` middleware. */
  readonly csrf?: CsrfOptions
  /** CORS policy for the named `cors` middleware. Without it, no origin is allowed. */
  readonly cors?: CorsOptions
  /** Registers the named `rateLimit` middleware and requires the `@factoria-js/cache` plugin. */
  readonly rateLimit?: RateLimitOptions
}
