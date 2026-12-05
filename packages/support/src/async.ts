/**
 * Promise helpers: limits, retries, timeouts, deduplication, debouncing and waiting. Timers are cleared on every
 * path, so a rejected task never leaves a beat running. No Node built-ins.
 */

import { abortReason } from './index.ts'

/** A concurrency limiter. See {@link createLimiter}. */
export interface Limiter {
  /** Runs `task` once a slot is free. A task that throws still releases its slot. */
  run<T>(task: () => Promise<T> | T): Promise<T>
  /** Rejects every queued task with code `ECLEARED`. Running tasks are left alone. */
  clear(reason?: unknown): void
  /** How many tasks are running. */
  readonly active: number
  /** How many tasks are waiting for a slot. */
  readonly pending: number
}

/** The error a cleared limiter rejects its queued tasks with. */
export class LimiterClearedError extends Error {
  readonly code = 'ECLEARED'
  constructor(reason?: unknown) {
    super('The limiter was cleared before this task started.', { cause: reason })
    this.name = 'LimiterClearedError'
  }
}

/** A limiter that runs at most `concurrency` tasks at once and queues the rest in arrival order. */
export function createLimiter(concurrency: number): Limiter {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError(`concurrency must be a positive integer, got ${concurrency}`)
  const queue: { task: () => Promise<unknown> | unknown; resolve: (value: unknown) => void; reject: (error: unknown) => void }[] = []
  let active = 0
  let cleared = false

  function next(): void {
    // `cleared` is set by clear() between calls; the loop re-reads it on every pass, which is the intent.
    for (;;) {
      if (cleared || active >= concurrency || queue.length === 0) return
      const entry = queue.shift()!
      active++
      Promise.resolve()
        .then(entry.task)
        .then(entry.resolve, entry.reject)
        .finally(() => {
          active--
          next()
        })
    }
  }

  return {
    run<T>(task: () => Promise<T> | T): Promise<T> {
      if (cleared) return Promise.reject(new LimiterClearedError())
      return new Promise<T>((resolve, reject) => {
        queue.push({ task, resolve: resolve as (value: unknown) => void, reject })
        next()
      })
    },
    clear(reason?: unknown) {
      cleared = true
      for (const entry of queue.splice(0)) entry.reject(new LimiterClearedError(reason))
    },
    get active() {
      return active
    },
    get pending() {
      return queue.length
    },
  }
}

/**
 * Waits `ms` milliseconds and rejects with the signal's reason when it aborts. Unlike a resolve-on-abort wait, this
 * rejects, so an abort can be told apart from a finished wait, and the timer is cleared on abort so nothing keeps
 * the process alive. Throws a `RangeError` above 2147483647 ms, the `setTimeout` limit.
 */
export function sleep(ms: number, options: { readonly signal?: AbortSignal } = {}): Promise<void> {
  if (!Number.isFinite(ms) || ms < 0) return Promise.reject(new RangeError(`ms must be a non-negative number, got ${ms}`))
  if (ms > 2_147_483_647) return Promise.reject(new RangeError(`ms must be at most 2147483647 (the setTimeout limit), got ${ms}`))
  const signal = options.signal
  if (signal?.aborted === true) return Promise.reject(abortReason(signal))
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort(): void {
      clearTimeout(timer)
      reject(abortReason(signal!))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Options for {@link retry}. */
export interface RetryOptions {
  /** Extra attempts after the first. Default `3`. */
  readonly retries?: number
  /** Delay before the first retry, in ms. Default `100`. */
  readonly minDelayMs?: number
  /** Cap on the delay, in ms. Default `10_000`. */
  readonly maxDelayMs?: number
  /** Multiplier applied to the delay after each failure. Default `2`. */
  readonly factor?: number
  /** Random share (`0`–`1`) subtracted from each delay so parallel callers do not retry in lockstep. Default `0.2`. */
  readonly jitter?: number
  /** Return `false` to stop retrying that error. Default: retry every error. */
  readonly shouldRetry?: (error: unknown, attempt: number) => boolean
  /** Reads a `Retry-After`-style delay from the error, in ms; it wins over the computed backoff. */
  readonly retryAfterMs?: (error: unknown) => number | undefined
  /** Called after each failure, before the delay. */
  readonly onRetry?: (error: unknown, attempt: number, delayMs: number) => void
  /** Stops the loop between attempts. */
  readonly signal?: AbortSignal
}

/**
 * Runs `fn` until it succeeds or the retries are spent, then rejects with the last error. The delay before each retry
 * grows by `factor` from `minDelayMs` up to `maxDelayMs`, minus up to `jitter` of itself.
 */
export async function retry<T>(fn: (attempt: number) => Promise<T> | T, options: RetryOptions = {}): Promise<T> {
  const retries = options.retries ?? 3
  if (!Number.isInteger(retries) || retries < 0) throw new RangeError(`retries must be a non-negative integer, got ${retries}`)
  const minDelayMs = options.minDelayMs ?? 100
  const maxDelayMs = options.maxDelayMs ?? 10_000
  const factor = options.factor ?? 2
  const jitter = options.jitter ?? 0.2
  let lastError: unknown
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (options.signal?.aborted === true) throw abortReason(options.signal)
    try {
      return await fn(attempt)
    } catch (error) {
      lastError = error
      if (attempt === retries) break
      if (options.shouldRetry !== undefined && !options.shouldRetry(error, attempt)) break
      const explicit = options.retryAfterMs?.(error)
      const base = Math.min(minDelayMs * factor ** attempt, maxDelayMs)
      const delayMs = explicit ?? Math.max(0, Math.round(base - base * jitter * Math.random()))
      options.onRetry?.(error, attempt, delayMs)
      if (delayMs > 0) await sleep(delayMs, { signal: options.signal })
    }
  }
  throw lastError
}

/**
 * Rejects when `work` does not settle within `ms`. A function `work` receives an `AbortSignal` that aborts on
 * timeout, so a fetch it started is cancelled; a late result is ignored. `error` replaces the default `TimeoutError`.
 */
export function withTimeout<T>(work: Promise<T> | ((signal: AbortSignal) => Promise<T>), ms: number, options: { readonly signal?: AbortSignal; readonly error?: unknown } = {}): Promise<T> {
  if (!Number.isFinite(ms) || ms < 0) return Promise.reject(new RangeError(`ms must be a non-negative number, got ${ms}`))
  const controller = new AbortController()
  const outer = options.signal
  const forward = (): void => controller.abort(abortReason(outer!))
  if (outer?.aborted === true) forward()
  else outer?.addEventListener('abort', forward, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = options.error ?? new DOMException(`The operation timed out after ${ms} ms`, 'TimeoutError')
      controller.abort(error)
      reject(error)
    }, ms)
  })
  const run = typeof work === 'function' ? Promise.resolve().then(() => work(controller.signal)) : work
  return Promise.race([run, timeout]).finally(() => {
    clearTimeout(timer)
    outer?.removeEventListener('abort', forward)
  })
}

/** A deduplicator. See {@link singleFlight}. */
export interface Flight {
  /** Runs `work` for `key`, or joins the call already in flight for it. */
  <T>(key: string, work: () => Promise<T>): Promise<T>
  /** The number of calls in flight. */
  readonly size: number
}

/**
 * Calls with the same key while one is in flight share its promise, so N concurrent cache misses become one
 * upstream call. The entry is removed when the call settles, whatever the outcome, so a failure is not cached.
 */
export function singleFlight(): Flight {
  const flights = new Map<string, Promise<unknown>>()
  const call = <T,>(key: string, work: () => Promise<T>): Promise<T> => {
    const existing = flights.get(key)
    if (existing !== undefined) return existing as Promise<T>
    const started = Promise.resolve().then(work)
    flights.set(key, started)
    return started.finally(() => {
      flights.delete(key)
    })
  }
  return Object.assign(call, {
    get size() {
      return flights.size
    },
  })
}

/** A function that can be debounced or throttled. See {@link debounce} and {@link throttle}. */
export interface Controlled<A extends readonly unknown[]> {
  (...args: A): void
  /** Drops a pending trailing call. */
  cancel(): void
  /** Runs a pending trailing call now. */
  flush(): void
  /** Whether a trailing call is scheduled. */
  pending(): boolean
}

/** Options for {@link debounce} and {@link throttle}. */
export interface CancelableOptions {
  /** Run on the leading edge. Default `false` for debounce, `true` for throttle. */
  readonly leading?: boolean
  /** Run on the trailing edge. Default `true` for debounce, `false` for throttle. */
  readonly trailing?: boolean
}

/**
 * Debounces `fn`: a call within `waitMs` of the last one restarts the wait, so `fn` runs once after the burst.
 * `leading` runs it on the first call too; `maxWaitMs` forces a run when a burst never pauses. Throws a `RangeError`
 * for an invalid wait.
 */
export function debounce<A extends readonly unknown[]>(fn: (...args: A) => void, waitMs: number, options: CancelableOptions & { readonly maxWaitMs?: number; readonly now?: () => number } = {}): Controlled<A> {
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new RangeError(`waitMs must be a non-negative number, got ${waitMs}`)
  const leading = options.leading ?? false
  const trailing = options.trailing ?? true
  const now = options.now ?? Date.now
  let timer: ReturnType<typeof setTimeout> | undefined
  let firstCallAt: number | undefined
  let lastArgs: A | undefined
  let running = false

  const run = (): void => {
    timer = undefined
    firstCallAt = undefined
    if (lastArgs === undefined || !trailing) return
    const args = lastArgs
    lastArgs = undefined
    running = true
    try {
      fn(...args)
    } finally {
      running = false
    }
  }

  const wrapped = ((...args: A) => {
    lastArgs = args
    if (firstCallAt === undefined) firstCallAt = now()
    const maxWait = options.maxWaitMs
    if (maxWait !== undefined && now() - firstCallAt >= maxWait) {
      if (timer !== undefined) clearTimeout(timer)
      run()
      return
    }
    if (leading && timer === undefined && !running) {
      running = true
      try {
        fn(...args)
      } finally {
        running = false
      }
      lastArgs = trailing ? args : undefined
    }
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(run, waitMs)
  }) as Controlled<A>

  wrapped.cancel = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    firstCallAt = undefined
    lastArgs = undefined
  }
  wrapped.flush = () => {
    if (timer !== undefined) clearTimeout(timer)
    run()
  }
  wrapped.pending = () => lastArgs !== undefined
  return wrapped
}

/**
 * Throttles `fn` to at most one run per `intervalMs`. With `leading` (the default) the first call runs at once; with
 * `trailing` the last call of the interval runs when it ends. Throws a `RangeError` for an invalid interval.
 */
export function throttle<A extends readonly unknown[]>(fn: (...args: A) => void, intervalMs: number, options: CancelableOptions & { readonly now?: () => number } = {}): Controlled<A> {
  if (!Number.isFinite(intervalMs) || intervalMs < 0) throw new RangeError(`intervalMs must be a non-negative number, got ${intervalMs}`)
  const leading = options.leading ?? true
  const trailing = options.trailing ?? false
  const now = options.now ?? Date.now
  let lastRunAt: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let pendingArgs: A | undefined

  const run = (args: A): boolean => {
    lastRunAt = now()
    fn(...args)
    return true
  }

  const wrapped = ((...args: A) => {
    const current = now()
    if (lastRunAt === undefined || current - lastRunAt >= intervalMs) {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      pendingArgs = undefined
      if (leading) run(args)
      else lastRunAt = current
      return
    }
    if (!trailing) return
    pendingArgs = args
    if (timer !== undefined) return
    const wait = Math.max(0, intervalMs - (current - lastRunAt))
    timer = setTimeout(() => {
      timer = undefined
      if (pendingArgs === undefined) return
      const queued = pendingArgs
      pendingArgs = undefined
      run(queued)
    }, wait)
  }) as Controlled<A>

  wrapped.cancel = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    pendingArgs = undefined
  }
  wrapped.flush = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (pendingArgs === undefined) return
    const queued = pendingArgs
    pendingArgs = undefined
    run(queued)
  }
  wrapped.pending = () => pendingArgs !== undefined
  return wrapped
}

/** A per-key mutex. See {@link createKeyedMutex}. */
export interface KeyedMutex {
  /** Runs `task` after every earlier task with the same key has settled. Different keys run in parallel. */
  run<T>(key: string, task: () => Promise<T> | T): Promise<T>
  /** Whether a task holds or is queued for `key`. */
  isLocked(key: string): boolean
}

/** Tasks with the same key run one at a time in arrival order; different keys run in parallel. */
export function createKeyedMutex(): KeyedMutex {
  const tails = new Map<string, Promise<unknown>>()
  return {
    run<T>(key: string, task: () => Promise<T> | T): Promise<T> {
      const previous = tails.get(key) ?? Promise.resolve()
      const started = previous.then(task, task)
      const tail = started.then(
        () => undefined,
        () => undefined,
      )
      tails.set(key, tail)
      void tail.then(() => {
        // Only the last queued task clears the key, so a task queued while this one ran keeps the lock alive.
        if (tails.get(key) === tail) tails.delete(key)
      })
      return started
    },
    isLocked(key: string): boolean {
      return tails.has(key)
    },
  }
}

/** A memoized async function. See {@link memoizeAsync}. */
export interface MemoizedAsync<A extends readonly unknown[], R> {
  (...args: A): Promise<R>
  /** Forgets every cached result. */
  clear(): void
  /** Forgets the result for the given arguments. */
  delete(...args: A): void
}

/** Options for {@link memoizeAsync}. */
export interface MemoizeAsyncOptions<A extends readonly unknown[]> {
  /** Maximum cached results. Oldest is dropped first. Omit for no limit. */
  readonly max?: number
  /** How long a result stays cached, in ms. Omit to keep it until cleared. */
  readonly ttlMs?: number
  /** Builds the cache key from the arguments. Default: a stable JSON string of the arguments. */
  readonly key?: (...args: A) => string
  /** Cache a rejection too, so a failing call is not retried on every use. Default `false`. */
  readonly cacheRejections?: boolean
}

/** Caches resolved results per key. A rejection is not cached unless `cacheRejections`. */
export function memoizeAsync<A extends readonly unknown[], R>(fn: (...args: A) => Promise<R>, options: MemoizeAsyncOptions<A> = {}): MemoizedAsync<A, R> {
  const keyOf = options.key ?? ((...args: A) => JSON.stringify(args))
  const cache = new Map<string, { promise: Promise<R>; expiresAt: number | undefined }>()
  const now = Date.now

  const drop = (key: string): void => {
    cache.delete(key)
  }

  const wrapped = ((...args: A): Promise<R> => {
    const key = keyOf(...args)
    const hit = cache.get(key)
    if (hit !== undefined) {
      if (hit.expiresAt === undefined || hit.expiresAt > now()) return hit.promise
      drop(key)
    }
    const promise = Promise.resolve().then(() => fn(...args))
    if (options.cacheRejections !== true) promise.catch(() => drop(key))
    cache.set(key, { promise, expiresAt: options.ttlMs === undefined ? undefined : now() + options.ttlMs })
    if (options.max !== undefined) {
      while (cache.size > options.max) {
        const oldest = cache.keys().next()
        if (oldest.done === true) break
        drop(oldest.value)
      }
    }
    return promise
  }) as MemoizedAsync<A, R>

  wrapped.clear = () => cache.clear()
  wrapped.delete = (...args: A) => {
    drop(keyOf(...args))
  }
  return wrapped
}

/**
 * Polls `check` every `intervalMs` until it returns a truthy value, then resolves with it. Rejects on `timeoutMs`
 * with a `TimeoutError` and on `signal` with its reason. The timer is cleared on every path.
 */
export async function waitFor<T>(check: () => T | Promise<T>, options: { readonly intervalMs?: number; readonly timeoutMs?: number; readonly signal?: AbortSignal } = {}): Promise<T> {
  const intervalMs = options.intervalMs ?? 100
  const timeoutMs = options.timeoutMs ?? 30_000
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (options.signal?.aborted === true) throw abortReason(options.signal)
    const value = await check()
    if (value) return value
    if (Date.now() >= deadline) throw new DOMException(`No result within ${timeoutMs} ms`, 'TimeoutError')
    await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())), { signal: options.signal })
  }
}

/** A settled outcome: `ok` with the value, or not `ok` with the error. Never rejects. */
export type Settled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }

/** Settles `promise` into a value, so a caller can inspect a failure without a `try`. Never rejects. */
export async function once<T>(promise: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await promise }
  } catch (error) {
    return { ok: false, error }
  }
}
