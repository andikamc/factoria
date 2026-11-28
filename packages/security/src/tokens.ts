import { createHmac, timingSafeEqual } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'

/**
 * Signed, expiring tokens: `base64url(JSON payload) + '.' + base64url(HMAC-SHA256(secret, first part))`.
 * The payload holds the claims and `exp` (epoch ms). There is no fallback key: a secret shorter than 32
 * characters is refused with FCT_E031, so a token is never signed with a random or fixed key.
 */

export type TokenClaims = Readonly<Record<string, string | number | boolean>>

export interface TokenOptions {
  readonly secret: string
  /** Lifetime in ms from `now()`. Must be a positive finite number. */
  readonly ttlMs: number
  /** Clock in epoch ms. Default `Date.now`. */
  readonly now?: () => number
}

export interface VerifyTokenOptions {
  readonly secret: string
  /** Claims that must equal exactly; any other value (or a missing claim) makes the token invalid. */
  readonly expect?: TokenClaims
  /** Clock in epoch ms. Default `Date.now`. */
  readonly now?: () => number
}

const MIN_SECRET_LENGTH = 32

function assertSecret(secret: string): void {
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new FactoriaError('FCT_E031', `The token secret must be at least ${MIN_SECRET_LENGTH} characters. No fallback key is used.`)
  }
}

function sign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url')
}

/**
 * Signs `claims` with an expiry of `ttlMs`. A claim named `exp` is a programmer error and throws a RangeError,
 * because `exp` is written by this function.
 */
export function signToken(claims: TokenClaims, options: TokenOptions): string {
  assertSecret(options.secret)
  if (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0) throw new RangeError('signToken(): ttlMs must be a positive finite number of ms.')
  if (Object.hasOwn(claims, 'exp')) throw new RangeError('signToken(): "exp" is set by signToken and cannot be a claim.')
  const now = options.now ?? Date.now
  const payload = Buffer.from(JSON.stringify({ ...claims, exp: now() + options.ttlMs })).toString('base64url')
  return `${payload}.${sign(options.secret, payload)}`
}

/**
 * Returns the claims (including `exp`) when the token is authentic, unexpired and matches every `expect` value.
 * Otherwise returns undefined. Bad token input never throws; only a short secret does (FCT_E031).
 */
export function verifyToken(token: string, options: VerifyTokenOptions): Record<string, string | number | boolean> | undefined {
  assertSecret(options.secret)
  if (typeof token !== 'string') return undefined
  const parts = token.split('.')
  if (parts.length !== 2) return undefined
  const [payload, signature] = parts as [string, string]
  const expected = Buffer.from(sign(options.secret, payload), 'utf8')
  const given = Buffer.from(signature, 'utf8')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
  let claims: unknown
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof claims !== 'object' || claims === null || Array.isArray(claims)) return undefined
  const record = claims as Record<string, unknown>
  const exp = record.exp
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return undefined
  const now = options.now ?? Date.now
  if (now() >= exp) return undefined
  for (const [key, value] of Object.entries(options.expect ?? {})) {
    if (!Object.hasOwn(record, key) || record[key] !== value) return undefined
  }
  return record as Record<string, string | number | boolean>
}
