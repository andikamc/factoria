/**
 * Connect retry for transient connection exhaustion (1.2.0). Only the acquisition of a connection is retried:
 * a query that may have reached the server is never sent twice.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { FactoriaError } from '@factoria-js/core'

export interface ConnectRetryOptions {
  /** Total connection attempts, the first one included. Default 5. */
  readonly attempts?: number
  /** Upper bound in ms of all waits between attempts together. Default 2000. */
  readonly maxMs?: number
}

/** `false` turns retry off: the first refusal fails with FCT_E070. */
export type ConnectRetry = ConnectRetryOptions | false

const DEFAULT_ATTEMPTS = 5
const DEFAULT_MAX_MS = 2000
/** First wait; each later one doubles: 100, 200, 400, 800 ms caps (1.5 s) fit the default 2 s budget. */
const BASE_DELAY_MS = 100

/** MySQL/MariaDB refusing a NEW connection because a server-wide or per-user limit is reached. */
const MYSQL_EXHAUSTED_CODES: ReadonlySet<string> = new Set(['ER_CON_COUNT_ERROR', 'ER_TOO_MANY_USER_CONNECTIONS', 'ER_USER_LIMIT_REACHED'])
const MYSQL_EXHAUSTED_ERRNOS: ReadonlySet<number> = new Set([1040, 1203, 1226])
/** PostgreSQL SQLSTATE too_many_connections. */
const PG_TOO_MANY_CONNECTIONS = '53300'

/** pg reports its connect timeouts without a code: the client's ("timeout expired") and the pool's wait. */
const PG_CONNECT_TIMEOUT = /timeout exceeded when trying to connect|^timeout expired$/i

/**
 * Why a failed connection attempt is worth repeating, or `false`: `'exhausted'` when the server is up but out of
 * connection slots (MySQL 1040/1203/1226, PostgreSQL 53300), `'timeout'` when the connect timed out. Wrong
 * credentials, an unknown database and a refused socket (server down) are not transient.
 */
export function transientConnectError(error: unknown): 'exhausted' | 'timeout' | false {
  if (typeof error !== 'object' || error === null) return false
  const { code, errno, message } = error as { code?: unknown; errno?: unknown; message?: unknown }
  if (typeof code === 'string' && (MYSQL_EXHAUSTED_CODES.has(code) || code === PG_TOO_MANY_CONNECTIONS)) return 'exhausted'
  if (typeof errno === 'number' && MYSQL_EXHAUSTED_ERRNOS.has(errno)) return 'exhausted'
  if (code === 'ETIMEDOUT' || (typeof message === 'string' && PG_CONNECT_TIMEOUT.test(message))) return 'timeout'
  return false
}

/** True when `transientConnectError` classifies `error`. */
export function isTransientConnectError(error: unknown): boolean {
  return transientConnectError(error) !== false
}

/** Validates `connectRetry` once, at connect time. */
export function resolveConnectRetry(retry: ConnectRetry | undefined, driver: string): Required<ConnectRetryOptions> | false {
  if (retry === false) return false
  const attempts = retry?.attempts ?? DEFAULT_ATTEMPTS
  const maxMs = retry?.maxMs ?? DEFAULT_MAX_MS
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 20) {
    throw new FactoriaError('FCT_E070', `${driver}() connectRetry.attempts must be an integer from 1 to 20, got ${String(attempts)}.`, { meta: { driver } })
  }
  if (!Number.isFinite(maxMs) || maxMs < 0 || maxMs > 60_000) {
    throw new FactoriaError('FCT_E070', `${driver}() connectRetry.maxMs must be from 0 to 60000, got ${String(maxMs)}.`, { meta: { driver } })
  }
  return { attempts, maxMs }
}

/**
 * Waits before attempts 2…n: exponential caps (100, 200, 400 … ms) with "equal jitter" (half the cap plus a random
 * half), so processes refused at the same moment spread out but still wait for slots to free up. Each wait is
 * clipped to the remaining budget, so the sum never exceeds `maxMs`; once the budget is spent there are no more attempts.
 */
export function retryDelays(retry: Required<ConnectRetryOptions>, random: () => number = Math.random): number[] {
  const delays: number[] = []
  let budget = retry.maxMs
  for (let index = 0; index < retry.attempts - 1; index++) {
    const cap = Math.min(BASE_DELAY_MS * 2 ** index, budget)
    if (cap <= 0) break
    const delay = Math.min(cap, Math.round(cap / 2 + (random() * cap) / 2))
    delays.push(delay)
    budget -= delay
  }
  return delays
}

export interface RetryHooks {
  readonly sleep?: (ms: number) => Promise<unknown>
  readonly random?: () => number
}

/**
 * Runs `acquire` until it succeeds, a non-transient error occurs (rethrown as is), or the retries are spent:
 * then `unavailable(lastError, attempts)` is thrown (FCT_E122).
 *
 * `maxMs` is ONE deadline for the whole acquisition, attempts included: a new attempt starts only while the deadline
 * is ahead, and a wait never runs past it, so the total is at most `maxMs` plus the one attempt in flight when it
 * passes (bounded by the driver's connect timeout). A connect timeout is repeated once at most.
 * With retry off, `acquire` runs once.
 */
export async function withConnectRetry<T>(
  retry: Required<ConnectRetryOptions> | false,
  acquire: () => Promise<T>,
  unavailable: (cause: unknown, attempts: number) => FactoriaError,
  hooks: RetryHooks = {},
): Promise<T> {
  if (retry === false) return acquire()
  const delays = retryDelays(retry, hooks.random)
  const deadline = Date.now() + retry.maxMs
  let timeouts = 0
  for (let attempt = 0; ; attempt++) {
    try {
      return await acquire()
    } catch (error) {
      const kind = transientConnectError(error)
      if (kind === false) throw error
      if (kind === 'timeout') timeouts++
      const delay = delays[attempt]
      const left = deadline - Date.now()
      // Out of attempts, a second timeout, or no time left for a wait AND another attempt: stop here.
      if (delay === undefined || timeouts > 1 || left <= delay) throw unavailable(error, attempt + 1)
      await (hooks.sleep ?? sleep)(delay)
    }
  }
}
