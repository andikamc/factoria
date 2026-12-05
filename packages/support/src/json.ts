/**
 * Prototype-safe JSON parsing for untrusted input. No Node built-ins.
 *
 * `JSON.parse` keeps a `__proto__` key as an own property, which is harmless by itself but becomes a prototype
 * pollution the moment a merge or a schema walk copies it onto an object. Parsing here drops those keys at every
 * depth and returns null-prototype objects, so the value is safe to merge even if the caller forgets.
 */

/** The keys that are always dropped: assigning one changes a prototype instead of a property. */
const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/** Options for {@link safeJsonParse}. */
export interface SafeJsonOptions {
  /** Maximum nesting depth. Text deeper than this throws an error with code `EDEPTH`. Default `64`. */
  readonly maxDepth?: number
}

/** The error {@link safeJsonParse} throws for input that nests deeper than `maxDepth`. */
export class JsonDepthError extends Error {
  readonly code = 'EDEPTH'
  constructor(maxDepth: number) {
    super(`JSON input is nested deeper than ${maxDepth} levels.`)
    this.name = 'JsonDepthError'
  }
}

function rebuild(value: unknown, depth: number, maxDepth: number): unknown {
  if (depth > maxDepth) throw new JsonDepthError(maxDepth)
  if (Array.isArray(value)) return value.map((item) => rebuild(item, depth + 1, maxDepth))
  if (typeof value !== 'object' || value === null) return value
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const [key, item] of Object.entries(value)) {
    if (UNSAFE_KEYS.has(key)) continue
    result[key] = rebuild(item, depth + 1, maxDepth)
  }
  return result
}

/**
 * `JSON.parse` that drops `__proto__`, `constructor` and `prototype` keys at every depth and returns null-prototype
 * objects. A `SyntaxError` from the parser passes through unchanged, so a caller can still tell malformed text from
 * text that is valid but too deep, which throws {@link JsonDepthError} with code `EDEPTH`.
 */
export function safeJsonParse(text: string, options: SafeJsonOptions = {}): unknown {
  const maxDepth = options.maxDepth ?? 64
  if (!Number.isInteger(maxDepth) || maxDepth < 1) throw new RangeError(`maxDepth must be a positive integer, got ${maxDepth}`)
  return rebuild(JSON.parse(text) as unknown, 1, maxDepth)
}

/**
 * {@link safeJsonParse} with a fallback: malformed text returns `fallback`. Only a `SyntaxError` is caught; a depth
 * error still throws, because that is a deliberate limit rather than malformed input.
 */
export function safeJsonParseOr<T>(text: string, fallback: T, options?: SafeJsonOptions): unknown | T {
  try {
    return safeJsonParse(text, options)
  } catch (error) {
    if (error instanceof SyntaxError) return fallback
    throw error
  }
}
