/**
 * Resilience helpers for promise code: a concurrency limiter, retry with backoff, a timeout that cancels its work,
 * single-flight deduplication, and debounce/throttle. Built on `node:` built-ins only. Bulk mapping, sleep and
 * abort-racing live in `@factoria-js/core` (`mapConcurrent`, `sleep`, `withAbort`) and are not repeated here.
 * Built on `node:` built-ins, plus `createLru` from `./data.ts` for `memoizeAsync`.
 */

import { createLru } from './data.ts'

export interface Limiter {
  /** Runs `task` once a slot is free. Queued tasks start in arrival order. */
  run<T>(task: () => Promise<T> | T): Promise<T>
  /** Tasks running now. */
  readonly active: number
  /** Tasks waiting for a slot. */
  readonly pending: number
  /** Rejects every queued task with an error whose `code` is `ECLEARED`. Running tasks are not affected. */
  clear(): void
}

interface QueuedTask {
  readonly start: () => void
  readonly reject: (error: unknown) => void
}


/**
 * Creates a limiter that runs at most `concurrency` tasks at once. A task that throws, synchronously or not, still
 * releases its slot.
 * @throws RangeError when `concurrency` is not a positive integer.
 */
export function createLimiter(concurrency: number): Limiter {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError(`concurrency must be a positive integer, got ${concurrency}`)
  let active = 0
  const queue: QueuedTask[] = []

  const drain = (): void => {
    while (active < concurrency) {
      const next = queue.shift()
      if (next === undefined) return
      active += 1
      next.start()
    }
  }

  return {
    run<T>(task: () => Promise<T> | T): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const start = (): void => {
          // The executor turns a synchronous throw from `task` into a rejection, so the slot is always released below.
          new Promise<T>((resolveTask) => resolveTask(task()))
            .then(resolve, reject)
            .finally(() => {
              active -= 1
              drain()
            })
        }
        queue.push({ start, reject })
        drain()
      })
    },
    get active() {
      return active
    },
    get pending() {
      return queue.length
    },
    clear() {
      for (const job of queue.splice(0)) job.reject(Object.assign(new Error('The limiter was cleared before this task started.'), { code: 'ECLEARED' }))
    },
  }
}

export interface RetryOptions {
  /** Retries after the first attempt. Default 3, so up to 4 attempts. */
  readonly retries?: number
  /** Backoff cap for the first retry, in ms. Default 100. */
  readonly minDelayMs?: number
  /** Upper bound of every wait, including a `retryAfterMs` hint, in ms. Default 30 000. */
  readonly maxDelayMs?: number
  /** Growth of the backoff cap per retry. Default 2. */
  readonly factor?: number
  /**
   * How the wait is drawn under its cap: `'full'` is uniform in [0, cap], `'equal'` is in [cap/2, cap],
   * `'none'` is the cap itself. Default `'full'`.
   */
  readonly jitter?: 'full' | 'equal' | 'none'
  /** Decides whether a failed attempt is retried. Default: retry every error. */
  readonly shouldRetry?: (error: unknown, attempt: number) => boolean | Promise<boolean>
  /** A server-given wait for this error (for example `Retry-After`). Used instead of backoff, capped at `maxDelayMs`. */
  readonly retryAfterMs?: (error: unknown) => number | undefined
  /** Called before each wait, with the failed attempt number and the wait in ms. */
  readonly onRetry?: (error: unknown, attempt: number, delayMs: number) => void
  /** Aborting stops the wait at once and rejects with `signal.reason`. */
  readonly signal?: AbortSignal
  /** Random source in [0, 1), for tests. Default `Math.random`. */
  readonly random?: () => number
}

/** Rejects a value that is not a finite number of at least `min`. */
function assertNumber(name: string, value: number, min: number): void {
  if (!Number.isFinite(value) || value < min) throw new RangeError(`${name} must be a finite number >= ${min}, got ${value}`)
}

/** The largest delay `setTimeout` honours; above it Node fires after 1 ms instead of waiting. */
const MAX_TIMER_MS = 2_147_483_647

/** Rejects a timer delay that is negative, not finite, or above {@link MAX_TIMER_MS}. */
function assertDelay(name: string, value: number): void {
  assertNumber(name, value, 0)
  if (value > MAX_TIMER_MS) throw new RangeError(`${name} must be at most ${MAX_TIMER_MS} ms (about 24.8 days), got ${value}`)
}

/**
 * Waits `ms` milliseconds (`0` waits one macrotask). Rejects with `signal.reason` when `signal` aborts, before or during
 * the wait, and clears its timer on every path. Unlike core's `sleep`, which resolves on abort, this one rejects, so the
 * caller can tell an abort from a finished wait.
 * @throws RangeError when `ms` is negative, NaN, non-finite, or above 2147483647 (the `setTimeout` limit).
 */
export function sleep(ms: number, options: { readonly signal?: AbortSignal } = {}): Promise<void> {
  assertDelay('ms', ms)
  const signal = options.signal
  if (signal?.aborted === true) return Promise.reject(signal.reason)
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Waits `ms`, or rejects with `signal.reason` as soon as `signal` aborts. The timer is cleared on abort. */
function sleepFor(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(signal.reason)
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Runs `fn` until it succeeds or the retries are spent. `fn` gets its 1-based attempt number and the signal.
 * When every attempt fails, it rejects with the LAST error, not a wrapper, so callers can test it directly.
 * A rejection that `shouldRetry` declines is rethrown at once.
 * @throws RangeError for a negative or non-finite number option; TypeError for an unknown `jitter`.
 */
export async function retry<T>(fn: (attempt: number, signal?: AbortSignal) => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const retries = options.retries ?? 3
  const minDelayMs = options.minDelayMs ?? 100
  const maxDelayMs = options.maxDelayMs ?? 30_000
  const factor = options.factor ?? 2
  const jitter = options.jitter ?? 'full'
  const random = options.random ?? Math.random
  const signal = options.signal
  if (!Number.isInteger(retries) || retries < 0) throw new RangeError(`retries must be a non-negative integer, got ${retries}`)
  assertNumber('minDelayMs', minDelayMs, 0)
  assertDelay('maxDelayMs', maxDelayMs)
  assertNumber('factor', factor, 1)
  if (jitter !== 'full' && jitter !== 'equal' && jitter !== 'none') throw new TypeError(`jitter must be 'full', 'equal' or 'none', got ${String(jitter)}`)

  const delayFor = (error: unknown, attempt: number): number => {
    const hinted = options.retryAfterMs?.(error)
    if (hinted !== undefined && Number.isFinite(hinted) && hinted >= 0) return Math.min(hinted, maxDelayMs)
    const cap = Math.min(maxDelayMs, minDelayMs * factor ** (attempt - 1))
    if (jitter === 'none') return cap
    if (jitter === 'equal') return cap / 2 + (random() * cap) / 2
    return random() * cap
  }

  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return await fn(attempt, signal)
    } catch (error) {
      if (attempt > retries) throw error
      if (signal?.aborted === true) throw signal.reason
      if (options.shouldRetry !== undefined && !(await options.shouldRetry(error, attempt))) throw error
      const delayMs = delayFor(error, attempt)
      options.onRetry?.(error, attempt, delayMs)
      await sleepFor(delayMs, signal)
    }
  }
}

export interface TimeoutOptions {
  /** Outer abort: rejects with `signal.reason` and aborts the work's signal. */
  readonly signal?: AbortSignal
  /** Builds the error on timeout. Default: an Error with code `ETIMEDOUT`. */
  readonly error?: () => Error
}

/**
 * Rejects if `work` has not settled within `ms`. When `work` is a function it receives an AbortSignal that aborts on
 * timeout or outer abort, so the work can stop. The timer is always cleared once the result is known. A late
 * result of `work` is ignored; it never rejects the returned promise.
 * @throws RangeError when `ms` is negative, not finite, or above 2147483647 (the `setTimeout` limit).
 */
export function withTimeout<T>(work: Promise<T> | ((signal: AbortSignal) => Promise<T>), ms: number, options: TimeoutOptions = {}): Promise<T> {
  assertDelay('ms', ms)
  const outer = options.signal
  return new Promise<T>((resolve, reject) => {
    if (outer?.aborted === true) {
      reject(outer.reason)
      return
    }
    const controller = new AbortController()
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const onOuterAbort = (): void => fail(outer?.reason)
    const settle = (action: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      outer?.removeEventListener('abort', onOuterAbort)
      action()
    }
    const fail = (reason: unknown): void => {
      controller.abort(reason)
      settle(() => reject(reason))
    }

    timer = setTimeout(() => {
      let error: unknown
      try {
        error = options.error?.() ?? Object.assign(new Error(`Timed out after ${ms} ms.`), { code: 'ETIMEDOUT' })
      } catch (thrown) {
        error = thrown
      }
      fail(error)
    }, ms)
    outer?.addEventListener('abort', onOuterAbort, { once: true })

    let promise: Promise<T>
    try {
      promise = typeof work === 'function' ? work(controller.signal) : work
    } catch (error) {
      promise = Promise.reject(error)
    }
    promise.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error)),
    )
  })
}

export interface SingleFlight<K, T> {
  (key: K, work: () => Promise<T>): Promise<T>
  /** Number of keys with a computation in flight. */
  readonly size: number
}

/**
 * Creates a deduplicator. Calls that arrive while `key` is in flight share its promise, and `work` runs once. The
 * entry is removed when the promise settles, on success or failure, so the next call runs fresh. Each key is
 * independent. The map lives in this process only.
 */
export function singleFlight<K, T>(): SingleFlight<K, T> {
  const flights = new Map<K, Promise<T>>()
  const run = (key: K, work: () => Promise<T>): Promise<T> => {
    const existing = flights.get(key)
    if (existing !== undefined) return existing
    // The executor turns a synchronous throw from `work` into a rejection.
    const flight = new Promise<T>((resolve) => resolve(work()))
    flights.set(key, flight)
    const forget = (): void => {
      if (flights.get(key) === flight) flights.delete(key)
    }
    flight.then(forget, forget)
    return flight
  }
  Object.defineProperty(run, 'size', { get: () => flights.size, enumerable: true })
  return run as SingleFlight<K, T>
}

export interface DebounceOptions {
  /** Call `fn` on the first call of a burst. Default false. */
  readonly leading?: boolean
  /** Call `fn` after the quiet period with the latest arguments. Default true. */
  readonly trailing?: boolean
  /** Longest a burst may defer its trailing call, in ms. */
  readonly maxWaitMs?: number
}

export interface Debounced<A extends unknown[]> {
  (...args: A): void
  /** Drops the queued call and clears the timers. */
  cancel(): void
  /** Runs the queued call now, if any, and ends the burst. */
  flush(): void
  /** True while a quiet period is running. */
  pending(): boolean
}

/**
 * Delays `fn` until `waitMs` have passed without a new call. The timers are not unref'd: they are application timers.
 * `cancel()` clears them.
 * @throws RangeError for an invalid wait, or when neither `leading` nor `trailing` is set.
 */
export function debounce<A extends unknown[]>(fn: (...args: A) => unknown, waitMs: number, options: DebounceOptions = {}): Debounced<A> {
  assertDelay('waitMs', waitMs)
  const leading = options.leading ?? false
  const trailing = options.trailing ?? true
  if (options.maxWaitMs !== undefined) assertDelay('maxWaitMs', options.maxWaitMs)
  if (!leading && !trailing) throw new RangeError('debounce needs leading, trailing or both.')
  const maxWaitMs = options.maxWaitMs
  let timer: ReturnType<typeof setTimeout> | undefined
  let maxTimer: ReturnType<typeof setTimeout> | undefined
  let pendingArgs: A | undefined

  const clearAll = (): void => {
    clearTimeout(timer)
    clearTimeout(maxTimer)
    timer = undefined
    maxTimer = undefined
  }
  const fire = (): void => {
    clearAll()
    const args = pendingArgs
    pendingArgs = undefined
    if (args !== undefined) fn(...args)
  }

  const debounced = (...args: A): void => {
    const starting = timer === undefined
    if (starting && leading) fn(...args)
    else if (trailing) pendingArgs = args
    if (starting && maxWaitMs !== undefined) maxTimer = setTimeout(fire, maxWaitMs)
    clearTimeout(timer)
    timer = setTimeout(fire, waitMs)
  }
  debounced.cancel = (): void => {
    clearAll()
    pendingArgs = undefined
  }
  debounced.flush = (): void => fire()
  debounced.pending = (): boolean => timer !== undefined
  return debounced
}

export interface ThrottleOptions {
  /** Call `fn` on the first call of a window. Default true. */
  readonly leading?: boolean
  /** Call `fn` at the end of a window with the latest arguments that arrived in it. Default true. */
  readonly trailing?: boolean
}

export interface Throttled<A extends unknown[]> {
  (...args: A): void
  /** Drops the queued call and clears the window timer. */
  cancel(): void
  /** Runs the queued call now, if any, and opens a new window. */
  flush(): void
  /** True while a trailing call is queued. */
  pending(): boolean
}

/**
 * Calls `fn` at most once per `intervalMs`. With `leading` the first call runs at once; with `trailing` the latest
 * call made during a window runs when the window ends. Options are validated as in `debounce`.
 * @throws RangeError for an invalid interval, or when neither `leading` nor `trailing` is set.
 */
export function throttle<A extends unknown[]>(fn: (...args: A) => unknown, intervalMs: number, options: ThrottleOptions = {}): Throttled<A> {
  assertDelay('intervalMs', intervalMs)
  const leading = options.leading ?? true
  const trailing = options.trailing ?? true
  if (!leading && !trailing) throw new RangeError('throttle needs leading, trailing or both.')
  let timer: ReturnType<typeof setTimeout> | undefined
  let pendingArgs: A | undefined

  const open = (): void => {
    timer = setTimeout(onWindowEnd, intervalMs)
  }
  const invoke = (args: A): void => {
    fn(...args)
    open()
  }
  function onWindowEnd(): void {
    timer = undefined
    const args = pendingArgs
    pendingArgs = undefined
    if (args !== undefined) invoke(args)
  }

  const throttled = (...args: A): void => {
    if (timer !== undefined) {
      if (trailing) pendingArgs = args
      return
    }
    if (leading) invoke(args)
    else {
      pendingArgs = args
      open()
    }
  }
  throttled.cancel = (): void => {
    clearTimeout(timer)
    timer = undefined
    pendingArgs = undefined
  }
  throttled.flush = (): void => {
    const args = pendingArgs
    if (args === undefined) return
    clearTimeout(timer)
    pendingArgs = undefined
    invoke(args)
  }
  throttled.pending = (): boolean => pendingArgs !== undefined
  return throttled
}

/** A keyed mutex: tasks with the same key run one at a time, in arrival order. Built by {@link createKeyedMutex}. */
export interface KeyedMutex<K> {
  /** Runs `task` once every earlier task with the same `key` has settled. Settles with the task's result. */
  run<T>(key: K, task: () => Promise<T> | T): Promise<T>
  /** True while a task for `key` is running or queued. */
  isLocked(key: K): boolean
  /** Keys with a task running or queued. A key leaves the count as soon as its last task settles. */
  readonly size: number
}

/**
 * Creates a mutex per key. Tasks with the same key never overlap and start in arrival order; tasks with different keys
 * run in parallel. A task that throws, synchronously or not, rejects its own call and releases its key for the next.
 * The entry for a key is removed when its last task settles, so the map does not grow with the number of keys seen.
 */
export function createKeyedMutex<K>(): KeyedMutex<K> {
  const tails = new Map<K, Promise<void>>()
  return {
    run<T>(key: K, task: () => Promise<T> | T): Promise<T> {
      const previous = tails.get(key) ?? Promise.resolve()
      const { promise: tail, resolve: release } = Promise.withResolvers<void>()
      tails.set(key, tail)
      return previous.then(async (): Promise<T> => {
        try {
          return await task()
        } finally {
          // Removed before the caller sees the result, so `size` is already settled when `run` settles.
          if (tails.get(key) === tail) tails.delete(key)
          release()
        }
      })
    },
    isLocked: (key) => tails.has(key),
    get size() {
      return tails.size
    },
  }
}

/** Options of {@link memoizeAsync}. */
export interface MemoizeAsyncOptions<A extends unknown[], K> {
  /** Cache key of a call. Default: the first argument, so `load(id)` is keyed by `id`. A call with no arguments has key `undefined`. */
  readonly key?: (...args: A) => K
  /** Most results held; the least recently used is evicted first. Default 1000. */
  readonly max?: number
  /** Lifetime of a result in ms. Omitted: results never expire. */
  readonly ttlMs?: number
  /** Caches a rejection too, so the same failing key is not retried until it expires or is deleted. Default false. */
  readonly cacheRejections?: boolean
}

/** A memoized async function. Built by {@link memoizeAsync}. */
export interface MemoizedAsync<A extends unknown[], T> {
  (...args: A): Promise<T>
  /** Drops every cached result. Calls in flight still finish and store their result. */
  clear(): void
  /** Drops the cached result for the key of these arguments. `true` when one was present. A call in flight is not cancelled. */
  delete(...args: A): boolean
}

type Settled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }

/**
 * Memoizes an async function. Results live in an LRU cache ({@link createLru}); concurrent calls with the same key share
 * one in-flight call ({@link singleFlight}). A rejection is not cached unless `cacheRejections` is set, so the next call
 * tries again. Results are per process and are not shared across processes.
 * @throws RangeError for an invalid `max` or `ttlMs`.
 */
export function memoizeAsync<A extends unknown[], T, K = unknown>(
  fn: (...args: A) => Promise<T> | T,
  options: MemoizeAsyncOptions<A, K> = {},
): MemoizedAsync<A, T> {
  const keyOf = options.key ?? ((...args: A) => args[0] as unknown as K)
  const cache = createLru<K, Settled<T>>({ max: options.max ?? 1000, ttlMs: options.ttlMs })
  const flights = singleFlight<K, T>()
  const memoized = (...args: A): Promise<T> => {
    const key = keyOf(...args)
    const hit = cache.get(key)
    if (hit !== undefined) return hit.ok ? Promise.resolve(hit.value) : Promise.reject(hit.error)
    return flights(key, async () => {
      try {
        const value = await fn(...args)
        cache.set(key, { ok: true, value })
        return value
      } catch (error) {
        if (options.cacheRejections === true) cache.set(key, { ok: false, error })
        throw error
      }
    })
  }
  memoized.clear = (): void => cache.clear()
  memoized.delete = (...args: A): boolean => cache.delete(keyOf(...args))
  return memoized
}

/** Options of {@link waitFor}. */
export interface WaitForOptions {
  /** Wait between the end of one predicate call and the start of the next, in ms. Default 50. */
  readonly intervalMs?: number
  /** Longest wait in ms before rejecting with an error whose `code` is `ETIMEDOUT`. Omitted: waits without a limit. */
  readonly timeoutMs?: number
  /** Aborting rejects the wait at once with `signal.reason`. */
  readonly signal?: AbortSignal
}

/**
 * Polls `predicate` until it returns a truthy value, then resolves with that value. Predicate calls never overlap. The
 * timeout also covers a predicate that never settles; its own promise is then left pending. A predicate that throws
 * rejects the wait with that error. Every timer is cleared when the wait settles.
 * @throws RangeError for an invalid `intervalMs` or `timeoutMs`.
 */
export function waitFor<T>(
  predicate: () => T | Promise<T>,
  options: WaitForOptions = {},
): Promise<Exclude<T, false | 0 | 0n | '' | null | undefined>> {
  const intervalMs = options.intervalMs ?? 50
  const timeoutMs = options.timeoutMs
  const signal = options.signal
  assertDelay('intervalMs', intervalMs)
  if (timeoutMs !== undefined) assertDelay('timeoutMs', timeoutMs)
  return new Promise<Exclude<T, false | 0 | 0n | '' | null | undefined>>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason)
      return
    }
    let settled = false
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    let pollTimer: ReturnType<typeof setTimeout> | undefined
    let wakePoll: (() => void) | undefined
    const settle = (action: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(deadlineTimer)
      clearTimeout(pollTimer)
      wakePoll?.()
      signal?.removeEventListener('abort', onAbort)
      action()
    }
    const onAbort = (): void => settle(() => reject(signal?.reason))
    if (timeoutMs !== undefined) {
      deadlineTimer = setTimeout(
        () => settle(() => reject(Object.assign(new Error(`Timed out after ${timeoutMs} ms.`), { code: 'ETIMEDOUT' }))),
        timeoutMs,
      )
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const poll = async (): Promise<void> => {
      for (;;) {
        let value: T
        try {
          value = await predicate()
        } catch (error) {
          settle(() => reject(error))
          return
        }
        if (settled) return
        if (value) {
          settle(() => resolve(value as Exclude<T, false | 0 | 0n | '' | null | undefined>))
          return
        }
        await new Promise<void>((wake) => {
          wakePoll = wake
          pollTimer = setTimeout(wake, intervalMs)
        })
        if (settled) return
      }
    }
    void poll()
  })
}

/**
 * Wraps `fn` so it runs on the first call only. Later calls return the first result, or rethrow the first error,
 * without calling `fn` again. An async `fn` therefore gives every caller the same promise.
 */
export function once<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  let outcome: { readonly ok: true; readonly value: R } | { readonly ok: false; readonly error: unknown } | undefined
  return (...args: A): R => {
    if (outcome === undefined) {
      try {
        outcome = { ok: true, value: fn(...args) }
      } catch (error) {
        outcome = { ok: false, error }
      }
    }
    if (outcome.ok) return outcome.value
    throw outcome.error
  }
}
