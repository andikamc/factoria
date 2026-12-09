/**
 * Prototype-safe JSON parsing for untrusted input. Dependency-free: `node:` built-ins only.
 *
 * The output matches http's request-body parser: `__proto__`, `constructor` and `prototype` keys are dropped at every
 * depth, and every object is rebuilt with a null prototype. A `SyntaxError` from `JSON.parse` passes through unchanged.
 */

export interface SafeJsonOptions {
  /**
   * Largest allowed nesting of arrays and objects, counting the outermost container as 1. Deeper input throws an
   * `Error` with code `EDEPTH`. Unset means no limit.
   */
  readonly maxDepth?: number
}

const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

function dropUnsafeKeys(key: string, value: unknown): unknown {
  return UNSAFE_KEYS.has(key) ? undefined : value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Copies objects into null-prototype ones, dropping unsafe keys, the same way http's `toSafeValue` does. */
function toSafeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toSafeValue)
  if (!isRecord(value)) return value
  const safe: Record<string, unknown> = Object.create(null)
  for (const key of Object.keys(value)) {
    if (!UNSAFE_KEYS.has(key)) safe[key] = toSafeValue(value[key])
  }
  return safe
}

/** Deepest nesting of arrays and objects in `value`, the outermost container counting as 1. Scalars are 0. */
function depthOf(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0
  let deepest = 0
  const stack: Array<[unknown, number]> = [[value, 1]]
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const [current, depth] = item
    if (typeof current !== 'object' || current === null) continue
    deepest = Math.max(deepest, depth)
    const children: unknown[] = Array.isArray(current) ? current : Object.values(current)
    for (const child of children) stack.push([child, depth + 1])
  }
  return deepest
}

/**
 * `JSON.parse` that drops `__proto__`, `constructor` and `prototype` keys at every depth and returns null-prototype
 * objects, so the result can be merged or indexed without touching `Object.prototype`. Throws `SyntaxError` on
 * malformed text and `EDEPTH` when `options.maxDepth` is exceeded.
 */
export function safeJsonParse<T = unknown>(text: string, options: SafeJsonOptions = {}): T {
  if (options.maxDepth !== undefined && (!Number.isSafeInteger(options.maxDepth) || options.maxDepth < 0)) {
    throw new RangeError(`maxDepth must be a non-negative safe integer, got ${options.maxDepth}.`)
  }
  const parsed: unknown = JSON.parse(text, dropUnsafeKeys)
  if (options.maxDepth !== undefined && depthOf(parsed) > options.maxDepth) {
    throw Object.assign(new Error(`The JSON nests deeper than ${options.maxDepth} levels.`), { code: 'EDEPTH', limit: options.maxDepth })
  }
  return toSafeValue(parsed) as T
}

/** `safeJsonParse`, but returns `fallback` for malformed text. Only `SyntaxError` is caught; other errors rethrow. */
export function safeJsonParseOr<T>(text: string, fallback: T, options: SafeJsonOptions = {}): T {
  try {
    return safeJsonParse<T>(text, options)
  } catch (error) {
    if (error instanceof SyntaxError) return fallback
    throw error
  }
}
