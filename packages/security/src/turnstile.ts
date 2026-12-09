import { randomUUID } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { HttpContext, Logger } from '@factoria-js/core'
import type { Middleware } from './util.ts'
import { problem } from './util.ts'

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const DEFAULT_FIELD = 'cf-turnstile-response'
const HEADER = 'cf-turnstile-response'
const MAX_TOKEN_LENGTH = 2048
const TIMEOUT_MS = 5000

/** Options of {@link verifyTurnstile}. */
export interface TurnstileVerifyOptions {
  /** The Turnstile secret key of the site. Never logged. */
  readonly secretKey: string
  /** The action the widget must have run with (`data-action`). Checked when given. */
  readonly action?: string
  /** The hostname the token must have been issued for. Checked when given. */
  readonly hostname?: string
  /** The client address, sent as `remoteip` when known. */
  readonly remoteip?: string
  /** The `fetch` used for the siteverify call. Default: the global `fetch`. Tests inject a fake. */
  readonly fetch?: typeof fetch
  /** Receives a warning when the siteverify call fails. It never receives the token or the secret. */
  readonly logger?: Logger
}

/** Options of {@link turnstile}. */
export interface TurnstileOptions extends TurnstileVerifyOptions {
  /** Where the token is in a parsed body. Default `'cf-turnstile-response'`; the header of the same name is the fallback. */
  readonly field?: string
}

/**
 * Verifies a Cloudflare Turnstile token server-side at the siteverify endpoint. Resolves `true` only when Cloudflare
 * reports success and the optional `action` and `hostname` match. A missing token, a failed check or a failed call
 * resolves `false` (fail closed); a failed call is logged as a warning.
 * @throws FactoriaError FCT_E024 when `secretKey` is empty.
 */
export async function verifyTurnstile(token: string | undefined, options: TurnstileVerifyOptions): Promise<boolean> {
  if (typeof options.secretKey !== 'string' || options.secretKey === '') {
    throw new FactoriaError('FCT_E024', 'turnstile: secretKey must be a non-empty string.')
  }
  if (typeof token !== 'string' || token === '' || token.length > MAX_TOKEN_LENGTH) return false

  const form = new URLSearchParams({ secret: options.secretKey, response: token, idempotency_key: randomUUID() })
  if (options.remoteip !== undefined) form.set('remoteip', options.remoteip)
  try {
    const response = await (options.fetch ?? fetch)(SITEVERIFY_URL, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`siteverify answered ${response.status}`)
    const data: unknown = await response.json()
    if (typeof data !== 'object' || data === null) return false
    if (Reflect.get(data, 'success') !== true) return false
    if (options.action !== undefined && Reflect.get(data, 'action') !== options.action) return false
    if (options.hostname !== undefined && Reflect.get(data, 'hostname') !== options.hostname) return false
    return true
  } catch (error) {
    options.logger?.warn('turnstile: siteverify unavailable', { reason: error instanceof Error ? error.name : 'unknown' })
    return false
  }
}

function tokenOf(ctx: HttpContext, field: string): string | undefined {
  const body = ctx.body
  const fromBody = typeof body === 'object' && body !== null ? Reflect.get(body, field) : undefined
  if (typeof fromBody === 'string' && fromBody !== '') return fromBody
  const fromHeader = ctx.headers.get(HEADER)
  return fromHeader === null || fromHeader === '' ? undefined : fromHeader
}

/**
 * Middleware that requires a valid Cloudflare Turnstile token. The token is read from the parsed body field (default
 * `cf-turnstile-response`), else from the header of the same name. A missing or failed token answers `422` with `FCT_E155`
 * and the route handler does not run. The body must already be parsed, so use it on routes whose body is read.
 */
export function turnstile(options: TurnstileOptions): Middleware {
  if (typeof options.secretKey !== 'string' || options.secretKey === '') {
    throw new FactoriaError('FCT_E024', 'turnstile: secretKey must be a non-empty string.')
  }
  const field = options.field ?? DEFAULT_FIELD
  return async (ctx, next) => {
    const token = tokenOf(ctx, field)
    const verified = await verifyTurnstile(token, { ...options, remoteip: ctx.clientIp })
    if (!verified) return problem(ctx, new FactoriaError('FCT_E155', 'The captcha was missing or did not verify.'))
    return next()
  }
}
