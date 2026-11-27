import { FactoriaError } from './errors.ts'

const inFlight = new Map<string, Promise<unknown>>()

/** Options for {@link singleFlight}. */
export interface SingleFlightOptions {
  /** Stops this caller waiting (`FCT_E503`); the shared call keeps running for the other callers. */
  readonly signal?: AbortSignal | undefined
}

/**
 * Process-wide coalescing: while a call for `key` is in flight, every other caller of the same key
 * shares its promise instead of starting `fn` again (an OAuth token refresh, an identical embedding
 * or search request). The key is forgotten as soon as the call settles, so a later caller starts a
 * fresh call and a rejection is never cached.
 *
 * Unlike `memo()`, this is not bound to a request context. For coalescing across processes, guard
 * `fn` with a distributed lock such as `cache.lock()`.
 */
export function singleFlight<T>(key: string, fn: () => Promise<T> | T, options: SingleFlightOptions = {}): Promise<T> {
  const { signal } = options
  if (signal?.aborted === true) {
    return Promise.reject(new FactoriaError('FCT_E503', `singleFlight("${key}") was aborted before it started.`, { cause: signal.reason }))
  }
  let shared = inFlight.get(key) as Promise<T> | undefined
  if (shared === undefined) {
    const started = Promise.resolve().then(fn)
    const tracked = started.finally(() => {
      if (inFlight.get(key) === tracked) inFlight.delete(key)
    })
    // The caller that started the call may abort; keep an unobserved rejection from crashing the process.
    tracked.catch(() => {})
    inFlight.set(key, tracked)
    shared = tracked
  }
  if (signal === undefined) return shared
  const call = shared
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new FactoriaError('FCT_E503', `singleFlight("${key}") was aborted.`, { cause: signal.reason }))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    call.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}
