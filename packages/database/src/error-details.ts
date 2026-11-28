import { isFactoriaError } from '@factoria-js/core'

/** Driver-level details extracted from an error or its `cause` chain, without SQL text or bindings. */
export interface DbErrorDetails {
  /** Driver or SQLSTATE error code (for example `ER_DUP_ENTRY`, `23505`, or `ERR_SQLITE_ERROR`). */
  readonly code?: string
  /** Numeric engine error code (`errno` on MySQL/Node, `errcode` on SQLite). */
  readonly errno?: number
  /** SQLSTATE reported by the driver (for example `23000` on MySQL). */
  readonly sqlState?: string
  /** Human-readable error message from the driver, without SQL text or bindings. */
  readonly message: string
}

interface RawDriverError {
  readonly code?: unknown
  readonly errno?: unknown
  readonly errcode?: unknown
  readonly sqlState?: unknown
  readonly sqlMessage?: unknown
  readonly errstr?: unknown
  readonly sql?: unknown
  readonly query?: unknown
  readonly message?: unknown
  readonly cause?: unknown
}

function isDriverError(error: unknown): error is RawDriverError {
  if (typeof error !== 'object' || error === null || isFactoriaError(error)) return false
  const raw = error as RawDriverError
  return (
    typeof raw.code === 'string' ||
    typeof raw.errno === 'number' ||
    typeof raw.errcode === 'number' ||
    typeof raw.sqlState === 'string' ||
    typeof raw.sqlMessage === 'string'
  )
}

function cleanMessage(raw: RawDriverError, fallback: unknown): string {
  let message =
    typeof raw.sqlMessage === 'string'
      ? raw.sqlMessage
      : typeof raw.message === 'string'
        ? raw.message
        : typeof raw.errstr === 'string'
          ? raw.errstr
          : String(fallback)
  if (typeof raw.sql === 'string' && raw.sql.length > 0) message = message.split(raw.sql).join('')
  if (typeof raw.query === 'string' && raw.query.length > 0) message = message.split(raw.query).join('')
  return message.trim()
}

/**
 * Walks `error` and its `cause` chain and returns `{ code?, errno?, sqlState?, message }` from the first
 * underlying driver error found, never including SQL text or bound values. Falls back to FactoriaError engine
 * metadata or `{ message }` when no driver error sits in the chain.
 */
export function dbErrorDetails(error: unknown): DbErrorDetails {
  const visited = new Set<unknown>()
  let firstFactoria: { readonly code?: string; readonly errno?: number; readonly sqlState?: string; readonly message: string } | undefined
  let current: unknown = error

  while (current !== undefined && current !== null && !visited.has(current)) {
    visited.add(current)

    if (isDriverError(current)) {
      const code = typeof current.code === 'string' ? current.code : undefined
      const errno = typeof current.errno === 'number' ? current.errno : typeof current.errcode === 'number' ? current.errcode : undefined
      const sqlState = typeof current.sqlState === 'string' ? current.sqlState : undefined
      const message = cleanMessage(current, current)
      return {
        ...(code === undefined ? {} : { code }),
        ...(errno === undefined ? {} : { errno }),
        ...(sqlState === undefined ? {} : { sqlState }),
        message,
      }
    }

    if (isFactoriaError(current) && firstFactoria === undefined) {
      const meta = current.meta
      const code = typeof meta.engineCode === 'string' ? meta.engineCode : undefined
      const errno = typeof meta.errno === 'number' ? meta.errno : undefined
      const sqlState = typeof meta.sqlState === 'string' ? meta.sqlState : undefined
      if (code !== undefined || errno !== undefined || sqlState !== undefined) {
        firstFactoria = {
          ...(code === undefined ? {} : { code }),
          ...(errno === undefined ? {} : { errno }),
          ...(sqlState === undefined ? {} : { sqlState }),
          message: current.message,
        }
      }
    }

    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined
  }

  if (firstFactoria !== undefined) return firstFactoria
  return { message: error instanceof Error ? error.message : String(error) }
}
