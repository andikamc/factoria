import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Creates a temporary directory under `options.dir` (default `os.tmpdir()`), runs `work` with its path and
 * removes the directory recursively afterwards, also when `work` throws. Resolves with `work`'s result.
 */
export async function withTempDir<T>(prefix: string, work: (path: string) => Promise<T> | T, options: { readonly dir?: string } = {}): Promise<T> {
  const path = await mkdtemp(join(options.dir ?? tmpdir(), prefix))
  try {
    return await work(path)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
}

/**
 * Settles like `promise`, but rejects with `signal.reason` as soon as the signal aborts, and rejects with it
 * when `promise` fails after an abort. The abort listener is always removed.
 */
export function withAbort<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise
      .then(resolve, (error: unknown) => reject(signal.aborted ? signal.reason : error))
      .finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/**
 * Runs `fn(item, index)` for every item with at most `limit` in flight and resolves with the results in input
 * order. The first rejection stops new items, waits for the ones in flight and rejects with that error. An abort
 * stops new items and rejects with `signal.reason` at once.
 * @throws RangeError when `limit` is not a positive integer.
 */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R> | R,
  options: { readonly signal?: AbortSignal } = {},
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`limit must be a positive integer, got ${limit}`)
  const signal = options.signal
  if (signal?.aborted) throw signal.reason
  const results: R[] = Array.from({ length: items.length })
  const failure: { failed: boolean; error?: unknown } = { failed: false }
  let next = 0
  const stopped = (): boolean => signal?.aborted === true
  const worker = async (): Promise<void> => {
    while (!failure.failed && !stopped() && next < items.length) {
      const index = next++
      try {
        results[index] = await fn(items[index] as T, index)
      } catch (error) {
        if (!failure.failed) Object.assign(failure, { failed: true, error })
      }
    }
  }
  const all = Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker)).then(() => {
    if (failure.failed) throw failure.error
    return results
  })
  return signal === undefined ? all : withAbort(signal, all)
}

/**
 * Waits `ms` milliseconds, resolving early if `options.signal` aborts (never rejecting on abort).
 * Throws a `RangeError` when `ms` is negative, NaN or non-finite.
 */
export function sleep(ms: number, options: { readonly signal?: AbortSignal } = {}): Promise<void> {
  if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`ms must be a non-negative finite number, got ${ms}`)
  const signal = options.signal
  if (signal?.aborted === true) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

async function* iterateBatches<T>(iterable: AsyncIterable<T> | Iterable<T>, size: number): AsyncGenerator<T[], void, undefined> {
  let batch: T[] = []
  for await (const item of iterable) {
    batch.push(item)
    if (batch.length === size) {
      yield batch
      batch = []
    }
  }
  if (batch.length > 0) yield batch
}

/**
 * Groups items from an async or sync iterable into arrays of up to `size` items. The final batch
 * may have fewer than `size` items.
 * @throws RangeError when `size` is not a positive integer.
 */
export function batchAsync<T>(iterable: AsyncIterable<T> | Iterable<T>, size: number): AsyncIterable<T[]> {
  if (!Number.isInteger(size) || size < 1) throw new RangeError(`size must be a positive integer, got ${size}`)
  return iterateBatches(iterable, size)
}
