/**
 * Deprecations (design §15). An API is deprecated for at least one minor release before
 * it is removed in the next major. Each deprecation has a stable `FCT_DEP###` code and warns once per
 * process through `process.emitWarning`, so `node --no-deprecation` and `--throw-deprecation` work.
 */

/** A registered deprecation: what replaces the API and when it goes away. */
export interface DeprecationInfo {
  /** `FCT_DEP001`, `FCT_DEP002`, … Never reused. */
  readonly code: `FCT_DEP${number}`
  /** What is deprecated and what to use instead. */
  readonly message: string
  /** The major version that removes it, e.g. `2.0.0`. */
  readonly removedIn: string
}

const warned = new Set<string>()

/**
 * Emits the deprecation warning the first time it is called in this process; later calls do
 * nothing. Returns true when a warning was emitted.
 */
export function deprecate(info: DeprecationInfo): boolean {
  if (warned.has(info.code)) return false
  warned.add(info.code)
  process.emitWarning(`${info.message} It will be removed in ${info.removedIn}.`, { type: 'DeprecationWarning', code: info.code })
  return true
}

/**
 * Wraps a function so its first call warns. `fn.name` and arity are kept for stack traces and
 * introspection.
 */
export function deprecated<A extends unknown[], R>(info: DeprecationInfo, fn: (...args: A) => R): (...args: A) => R {
  const wrapper = (...args: A): R => {
    deprecate(info)
    return fn(...args)
  }
  Object.defineProperty(wrapper, 'name', { value: fn.name })
  return wrapper
}

/**
 * Forgets which deprecations already warned (tests only).
 * @internal
 */
export function resetDeprecationsForTesting(): void {
  warned.clear()
}
