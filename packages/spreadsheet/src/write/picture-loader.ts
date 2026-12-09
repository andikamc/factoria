/**
 * A bounded photo loader (ADR 0019): `load(url)` downloads with the app's `fetch`, optionally passes the bytes
 * through the app's `transform`, and writes the result to the loader's own spool. The package makes no network
 * call of its own. A URL is fetched once. A network error, a 429 or a 5xx gets one more try after a short wait. `stats` counts distinct URLs.
 */
import { mkdtemp, rm, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PictureLoader, PictureLoaderOptions, PictureSource } from './picture-types.ts'

const DEFAULT_MAX_SOURCE_BYTES = 40 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_TIME_BUDGET_MS = 30 * 60_000
const DEFAULT_FAIL_RATIO = 0.3
const DEFAULT_FAIL_SAMPLE = 50
const DEFAULT_RETRIES = 1
const DEFAULT_RETRY_DELAY_MS = 500
/** The longest delay `setTimeout` takes; a longer budget is not timed. */
const MAX_TIMER_MS = 2_147_483_647

type Stop = 'timeBudget' | 'failRatio'

/** A failure worth one more try: the network, a 429 or a 5xx. Another 4xx, an oversized or empty body and a failed transform are final. */
class RetryableError extends Error {}

/** Waits `ms`, or rejects as soon as `signal` aborts. The timer never outlives the wait. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error('The picture load was aborted.'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
  })
}

/** Runs at most `limit` tasks at once; the rest wait in order. A finished task hands its slot to the next. */
function createPool(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0
  const waiting: (() => void)[] = []
  return async (task) => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve))
    else active += 1
    try {
      return await task()
    } finally {
      const next = waiting.shift()
      if (next === undefined) active -= 1
      else next()
    }
  }
}

/** `work`, or a rejection as soon as `signal` aborts: an app function that ignores the signal cannot hold the loader. */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason instanceof Error ? signal.reason : new Error('The picture load was aborted.'))
    if (signal.aborted) {
      // The work may still settle later; its result is no longer wanted.
      work.catch(() => undefined)
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/** The response body, refused once it passes `maxBytes`. The limit is checked while the body is read. */
async function readBody(response: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
  const tooLarge = (): Error => new Error(`The picture is larger than ${maxBytes} bytes.`)
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined)
    throw tooLarge()
  }
  const reader = response.body?.getReader()
  if (reader === undefined) throw new Error('The picture response has no body.')
  const onAbort = (): void => void reader.cancel(signal.reason).catch(() => undefined)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const chunks: Uint8Array[] = []
    let size = 0
    // A read that fails while the photo is still wanted is the network's failure; an abort is not.
    const next = async () => {
      try {
        return await reader.read()
      } catch (error) {
        if (signal.aborted) throw error
        throw new RetryableError('The picture download was cut off.', { cause: error })
      }
    }
    for (;;) {
      const { done, value } = await next()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw tooLarge()
      }
      chunks.push(value)
    }
    // A cancelled reader ends like a finished one, so a cut-off body must not pass as a whole picture.
    signal.throwIfAborted()
    if (size === 0) throw new Error('The picture response is empty.')
    return Buffer.concat(chunks)
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

const positiveInteger = (name: string, value: number): number => {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`createPictureLoader: ${name} must be a positive integer; got ${value}.`)
  return value
}

/**
 * A loader for picture cells: `load(url)` downloads with `options.fetch` in a pool of `concurrency`, optionally
 * passes the bytes through `options.transform`, and resolves to `{ path, key: url }` for a workbook cell. A URL is
 * fetched once. A network error, a 429 or a 5xx is tried once more (`retries`, `retryDelayMs`). A failed download rejects; once a budget stops the loader, `load()` resolves to `undefined`.
 * Close it after the workbook (`await using`), which removes its spool. Throws `RangeError` for a pool size that
 * is not a positive integer, or a negative `retries`.
 */
export function createPictureLoader(options: PictureLoaderOptions): PictureLoader {
  const concurrency = positiveInteger('concurrency', options.concurrency)
  const fetchPool = createPool(concurrency)
  const transformPool = createPool(positiveInteger('transformConcurrency', options.transformConcurrency ?? concurrency))
  const maxSourceBytes = options.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const timeBudgetMs = options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS
  const failRatio = options.failRatio ?? DEFAULT_FAIL_RATIO
  const failSample = options.failSample ?? DEFAULT_FAIL_SAMPLE
  const retries = options.retries ?? DEFAULT_RETRIES
  if (!Number.isInteger(retries) || retries < 0) throw new RangeError(`createPictureLoader: retries must be a non-negative integer; got ${retries}.`)
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS)
  const byUrl = new Map<string, Promise<PictureSource | undefined>>()
  const controller = new AbortController()
  let directory: Promise<string> | undefined
  let files = 0
  let budgetTimer: NodeJS.Timeout | undefined
  let requested = 0
  let loaded = 0
  let failed = 0
  let skipped = 0
  let stoppedBy: Stop | undefined
  let closing: Promise<void> | undefined

  const halted = (): boolean => stoppedBy !== undefined || closing !== undefined || options.signal?.aborted === true

  /** A tripped budget: nothing new starts, and what is in flight is aborted. */
  const stop = (reason: Stop): void => {
    if (stoppedBy !== undefined) return
    stoppedBy = reason
    controller.abort(new Error(`The picture loader stopped: ${reason}.`))
  }

  const store = async (bytes: Uint8Array): Promise<string> => {
    directory ??= mkdtemp(join(options.spoolDir ?? tmpdir(), 'fct-picture-loader-'))
    const parent = await directory
    files += 1
    const path = join(parent, String(files))
    await writeFile(path, bytes)
    return path
  }

  /** One request and its body. Throws RetryableError for what a second try may fix. */
  const download = async (url: string, signal: AbortSignal): Promise<Uint8Array> => {
    let response: Response
    try {
      response = await abortable(options.fetch(url, signal), signal)
    } catch (error) {
      if (signal.aborted) throw error
      throw new RetryableError('The picture request failed.', { cause: error })
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      const message = `The picture request answered HTTP ${response.status}.`
      throw response.status === 429 || response.status >= 500 ? new RetryableError(message) : new Error(message)
    }
    return readBody(response, maxSourceBytes, signal)
  }

  /** `download`, tried again after a wait while retries remain and the photo's own clock has not run out. */
  const downloadWithRetry = async (url: string, signal: AbortSignal): Promise<Uint8Array> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await download(url, signal)
      } catch (error) {
        if (!(error instanceof RetryableError) || attempt >= retries || signal.aborted) throw error
        await wait(retryDelayMs * (attempt + 1), signal)
      }
    }
  }

  const loadOne = (url: string): Promise<PictureSource | undefined> =>
    fetchPool(async () => {
      // A budget may have tripped while this URL waited for its slot.
      if (halted()) {
        skipped += 1
        return undefined
      }
      // One clock per photo, for its download, a retry and its transform together.
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs), ...(options.signal === undefined ? [] : [options.signal])])
      try {
        let bytes = await downloadWithRetry(url, signal)
        const transform = options.transform
        if (transform !== undefined) {
          const source = bytes
          bytes = await transformPool(() => abortable(transform(source, signal), signal))
        }
        const path = await store(bytes)
        loaded += 1
        return { path, key: url }
      } catch (error) {
        // Cut short by a budget, a close or the caller's cancel: not this photo's failure.
        if (halted()) {
          skipped += 1
          return undefined
        }
        failed += 1
        if (loaded + failed >= failSample && failed / (loaded + failed) > failRatio) stop('failRatio')
        throw error
      }
    })

  const load = (url: string): Promise<PictureSource | undefined> => {
    const existing = byUrl.get(url)
    if (existing !== undefined) return existing
    requested += 1
    if (halted()) {
      skipped += 1
      return Promise.resolve(undefined)
    }
    if (budgetTimer === undefined && Number.isFinite(timeBudgetMs) && timeBudgetMs <= MAX_TIMER_MS) {
      // The budget runs from the first photo asked for.
      budgetTimer = setTimeout(() => stop('timeBudget'), Math.max(0, timeBudgetMs))
      budgetTimer.unref()
    }
    const task = loadOne(url)
    // A failed photo that no workbook has taken yet must not be an unhandled rejection (ADR 0019).
    task.catch(() => undefined)
    byUrl.set(url, task)
    return task
  }

  const close = (): Promise<void> => {
    closing ??= (async () => {
      clearTimeout(budgetTimer)
      controller.abort(new Error('The picture loader was closed.'))
      await Promise.allSettled(byUrl.values())
      const parent = await directory?.catch(() => undefined)
      if (parent !== undefined) await rm(parent, { recursive: true, force: true })
    })()
    return closing
  }

  return Object.defineProperties(load, {
    stats: { get: () => ({ requested, loaded, failed, skipped, ...(stoppedBy === undefined ? {} : { stoppedBy }) }) },
    close: { value: close },
    [Symbol.asyncDispose]: { value: close },
  }) as PictureLoader
}
