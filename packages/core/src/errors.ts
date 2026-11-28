import { ERROR_CODES } from './contracts.ts'
import type { ErrorCode, ErrorCodeInfo, ProblemDetails, FactoriaErrorOptions, ValidationIssue } from './contracts.ts'

/** Every error thrown by the framework. Carries a stable `FCT_E*` code from `ERROR_CODES`. */
export class FactoriaError extends Error {
  readonly code: ErrorCode
  readonly status: number
  readonly issues: readonly ValidationIssue[]
  readonly meta: Readonly<Record<string, unknown>>
  readonly expose: boolean

  constructor(code: ErrorCode, message: string, options: FactoriaErrorOptions = {}) {
    super(message, 'cause' in options ? { cause: options.cause } : undefined)
    this.name = 'FactoriaError'
    this.code = code
    this.status = options.status ?? ERROR_CODES[code].status
    this.issues = options.issues ?? []
    this.meta = options.meta ?? {}
    this.expose = options.expose ?? false
  }

  /** RFC 9457 Problem Details. `detail` is included only when it is safe to show a client. */
  toProblem(requestId?: string): ProblemDetails {
    return {
      type: `urn:factoria:error:${this.code}`,
      title: ERROR_CODES[this.code].title,
      status: this.status,
      code: this.code,
      ...(this.expose || this.status < 500 ? { detail: this.message } : {}),
      ...(requestId === undefined ? {} : { requestId }),
      ...(this.issues.length > 0 ? { errors: this.issues } : {}),
    }
  }
}

/** True for errors created by the framework. */
export function isFactoriaError(value: unknown): value is FactoriaError {
  return value instanceof FactoriaError
}

/** The `ERROR_CODES` entry for `fct explain <code>`, or `undefined` for an unknown code. */
export function explain(code: string): ErrorCodeInfo | undefined {
  return Object.hasOwn(ERROR_CODES, code) ? ERROR_CODES[code as ErrorCode] : undefined
}

/**
 * Structural check for `ValidationError` from `@factoria-js/validator`. Core cannot import that package
 * (the validator depends on core), so it matches the shape the validator throws.
 */
function isValidationFailure(error: unknown): error is Error & { readonly issues: readonly { readonly message: string; readonly path: readonly unknown[] }[] } {
  if (!(error instanceof Error) || error.name !== 'ValidationError') return false
  const issues: unknown = Reflect.get(error, 'issues')
  return Array.isArray(issues) && issues.every((issue) => typeof issue === 'object' && issue !== null && typeof issue.message === 'string' && Array.isArray(issue.path))
}

/**
 * Problem Details for any thrown value. A thrown validator `ValidationError` answers 422 `FCT_E042` with
 * each issue as a JSON Pointer. Unknown errors become a 500 `FCT_E049`;
 * their message is included only when `debug` is true.
 */
export function toProblemDetails(error: unknown, options: { readonly requestId?: string; readonly debug?: boolean } = {}): ProblemDetails {
  if (isFactoriaError(error)) return error.toProblem(options.requestId)
  if (isValidationFailure(error)) {
    const issues = error.issues.map((issue) => ({ pointer: issue.path.length === 0 ? '#' : `#/${issue.path.map(String).join('/')}`, detail: issue.message }))
    return new FactoriaError('FCT_E042', 'Validation failed.', { expose: true, issues }).toProblem(options.requestId)
  }
  const info = ERROR_CODES.FCT_E049
  const detail = options.debug === true ? (error instanceof Error ? error.message : String(error)) : undefined
  return {
    type: 'urn:factoria:error:FCT_E049',
    title: info.title,
    status: info.status,
    code: 'FCT_E049',
    ...(detail === undefined ? {} : { detail }),
    ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
  }
}

/** Wraps a failure of a plugin or provider stage as `FCT_E025`: `[name] <stage> failed: <cause>`. */
export function pluginError(name: string, stage: string, cause: unknown): FactoriaError {
  const reason = cause instanceof Error ? cause.message : String(cause)
  return new FactoriaError('FCT_E025', `[${name}] ${stage} failed: ${reason}`, { cause, meta: { plugin: name, stage } })
}

/** Options for {@link errorFields}. */
export interface ErrorFieldsOptions {
  /** Include `error.stack` when available. Default `false`. */
  readonly stack?: boolean
}

/** Log-safe error summary returned by {@link errorFields}. */
export interface ErrorFields {
  /** Error class or name (defaults to `'Error'` for non-Error values). */
  readonly name: string
  /** Error message or stringified value. */
  readonly message: string
  /** Error code when the thrown value has a string or number `code` property. */
  readonly code?: string | number
  /** Stack trace, included only when `options.stack` is `true`. */
  readonly stack?: string
}

function safeErrorText(value: unknown): string {
  if (typeof value === 'symbol') return value.toString()
  try {
    return String(value)
  } catch {
    return '[Unserializable error]'
  }
}

/**
 * Extracts `{ name, message, code? }` from any thrown value as a plain object safe for structured logs.
 * Omits `stack` by default; pass `{ stack: true }` to include it when present.
 */
export function errorFields(error: unknown, options: ErrorFieldsOptions = {}): ErrorFields {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return {
      name: error.name || 'Error',
      message: error.message,
      ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
      ...(options.stack === true && error.stack !== undefined ? { stack: error.stack } : {}),
    }
  }
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
    const record = error as { name?: unknown; message: string; code?: unknown; stack?: unknown }
    return {
      name: typeof record.name === 'string' && record.name !== '' ? record.name : 'Error',
      message: record.message,
      ...(typeof record.code === 'string' || typeof record.code === 'number' ? { code: record.code } : {}),
      ...(options.stack === true && typeof record.stack === 'string' ? { stack: record.stack } : {}),
    }
  }
  return { name: 'Error', message: safeErrorText(error) }
}
