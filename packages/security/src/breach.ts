import { createHash } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { Logger } from '@factoria-js/core'

/** Options of {@link isPasswordBreached} and {@link assertNotBreached}. */
export interface BreachedPasswordOptions {
  /** The `fetch` used for the range request. Default: the global `fetch`. Tests inject a fake. */
  readonly fetch?: typeof fetch
  /** Milliseconds before the lookup gives up. Default 3000. */
  readonly timeoutMs?: number
  /** How many times a password must appear to count as breached: a whole number of 1 or more. Default 1. */
  readonly minCount?: number
  /**
   * What a failed lookup means. `false` (default) lets the password through, so an outage of the range API does not
   * block password changes; `true` counts it as breached. Either way a warning is logged.
   */
  readonly failClosed?: boolean
  /** Receives a warning when the lookup fails. It never receives the password or any part of its hash. */
  readonly logger?: Logger
}

const RANGE_URL = 'https://api.pwnedpasswords.com/range/'
const DEFAULT_TIMEOUT_MS = 3000

/**
 * Checks a password against the HaveIBeenPwned breach corpus with k-anonymity (OWASP AFCT 5.0 §6.2.4, NIST SP 800-63B §5.1.1.2).
 * Only the first five hex characters of the SHA-1 of the password are sent, with `Add-Padding: true`; the rest of the
 * hash is compared here. The password and the full hash never leave the process or reach the logger.
 * @returns `true` when the password appears at least `minCount` times in the breach data.
 * @throws FactoriaError FCT_E042 for an empty password, FCT_E024 for a bad `minCount` or `timeoutMs`.
 */
export async function isPasswordBreached(password: string, options: BreachedPasswordOptions = {}): Promise<boolean> {
  if (typeof password !== 'string' || password === '') {
    throw new FactoriaError('FCT_E042', 'password must be a non-empty string.', {
      expose: true,
      issues: [{ pointer: '#/password', detail: 'must be a non-empty string.' }],
    })
  }
  const minCount = options.minCount ?? 1
  if (!Number.isInteger(minCount) || minCount < 1) throw new FactoriaError('FCT_E024', 'breached password check: minCount must be a whole number of 1 or more.')
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new FactoriaError('FCT_E024', 'breached password check: timeoutMs must be a positive number.')

  const digest = createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase()
  const prefix = digest.slice(0, 5)
  const suffix = digest.slice(5)

  let body: string
  try {
    const response = await (options.fetch ?? fetch)(`${RANGE_URL}${prefix}`, {
      headers: { 'Add-Padding': 'true' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error(`range API answered ${response.status}`)
    body = await response.text()
  } catch (error) {
    const failClosed = options.failClosed === true
    options.logger?.warn('breached password check unavailable', { reason: error instanceof Error ? error.name : 'unknown', failClosed })
    return failClosed
  }

  for (const line of body.split('\n')) {
    const [hash, count] = line.trim().split(':')
    if (hash?.toUpperCase() === suffix) return Number(count) >= minCount
  }
  return false
}

/**
 * Throws `FCT_E154` (422) when the password is breached, otherwise resolves. Call it in the handler that sets a password,
 * after your own validation rules: `@factoria-js/validator` does not depend on this package, so combine the two yourself.
 * @throws FactoriaError FCT_E154 when the password appears in breach data.
 */
export async function assertNotBreached(password: string, options?: BreachedPasswordOptions): Promise<void> {
  if (await isPasswordBreached(password, options)) throw new FactoriaError('FCT_E154', 'The password appears in a known data breach.')
}
