import { availableParallelism } from 'node:os'
import { Worker } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import { FactoriaError } from '@factoria-js/core'

/** One unit of CPU-bound work: an export of a module, called with `args`. Closures cannot cross threads, so code is referenced by module. */
export interface ConcurrentTask {
  /** The module that exports the function: a `URL` (for example `new URL('./reports.ts', import.meta.url)`) or a path. */
  readonly module: URL | string
  /** The export to call. Default `'default'`. */
  readonly export?: string
  /** Arguments passed to the function. They cross threads as structured clones. */
  readonly args?: readonly unknown[]
}

/** Options of {@link concurrently}. */
export interface ConcurrentOptions {
  /** Most threads running at once. Default `min(4, availableParallelism())`. */
  readonly maxThreads?: number
  /** Terminates the remaining tasks and fails with FCT_E172 once this many ms have passed. */
  readonly timeoutMs?: number
  /** Memory limits for each worker thread. */
  readonly resourceLimits?: { readonly maxOldGenerationSizeMb?: number; readonly maxYoungGenerationSizeMb?: number; readonly codeRangeSizeMb?: number; readonly stackSizeMb?: number }
}

/** The most tasks one call accepts. */
const MAX_TASKS = 1024
/** How long a worker that finished a task stays in the pool before it is terminated. */
const IDLE_TIMEOUT_MS = 5_000

/**
 * The worker side, run with `eval: true`: it waits for jobs on its parent port, imports the module, calls the named
 * export and posts the outcome back under the job's id. Inline rather than a separate file, because the build (`tsc`)
 * emits only `.ts` sources into `dist`. An eval worker is CommonJS, and dynamic `import()` still loads ES modules from
 * there. The module cache inside the worker makes a repeated task's import free.
 */
const WORKER_SOURCE = `const { parentPort } = require('node:worker_threads')
parentPort.on('message', async ({ id, href, exportName, args }) => {
  try {
    const mod = await import(href)
    const fn = mod[exportName]
    if (typeof fn !== 'function') throw new TypeError('the task export "' + exportName + '" is not a function')
    const result = await fn(...args)
    parentPort.postMessage({ id, ok: true, result: result === undefined ? null : result })
  } catch (error) {
    parentPort.postMessage({ id, ok: false, message: String(error?.message ?? error), stack: error?.stack === undefined ? undefined : String(error.stack) })
  }
})`

/** The outcome a worker posts for one job. */
interface WorkerReply {
  readonly id: number
  readonly ok: boolean
  readonly result?: unknown
  readonly message?: string
  readonly stack?: string
}

/** The task a pooled worker is running now. */
interface Job {
  readonly id: number
  readonly onReply: (reply: WorkerReply) => void
  readonly onLost: (cause: unknown) => void
}

/** One pooled worker thread. Workers with the same resource limits share a pool key and can serve each other's tasks. */
interface Pooled {
  readonly key: string
  readonly worker: Worker
  job: Job | undefined
  dead: boolean
  idleTimer: ReturnType<typeof setTimeout> | undefined
}

// Idle workers per pool key. A worker is here only while it has no job and is unref'd, so it never keeps the process alive.
const idle = new Map<string, Pooled[]>()
let nextJobId = 0

function hrefOf(module: URL | string): string {
  if (module instanceof URL) return module.href
  if (module.startsWith('file:')) return module
  return pathToFileURL(module).href
}

/** The canonical key of a set of resource limits: the same limits in any key order share a pool. `''` when there are none. */
function poolKey(limits: ConcurrentOptions['resourceLimits']): string {
  if (limits === undefined) return ''
  const entries = Object.entries(limits)
    .filter(([, value]) => value !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return JSON.stringify(entries)
}

function removeIdle(entry: Pooled): void {
  const list = idle.get(entry.key)
  if (list === undefined) return
  const position = list.indexOf(entry)
  if (position !== -1) list.splice(position, 1)
}

/** Terminates a worker for good: it is never reused. Used on timeout, abort, a crash and an idle timeout. */
function discard(entry: Pooled): void {
  if (entry.dead) return
  entry.dead = true
  entry.job = undefined
  if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer)
  removeIdle(entry)
  void entry.worker.terminate()
}

/** Takes an idle worker with these limits, or starts a new one. The worker is ref'd while it runs a job. */
function acquire(key: string, limits: ConcurrentOptions['resourceLimits']): Pooled {
  const reused = idle.get(key)?.pop()
  if (reused !== undefined) {
    if (reused.idleTimer !== undefined) clearTimeout(reused.idleTimer)
    reused.idleTimer = undefined
    reused.worker.ref()
    return reused
  }
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    ...(limits === undefined ? {} : { resourceLimits: limits }),
  })
  const entry: Pooled = { key, worker, job: undefined, dead: false, idleTimer: undefined }
  // A crash or an exit while a job runs: that job fails, and the worker is never reused.
  const lost = (cause: unknown): void => {
    if (entry.dead) return
    const job = entry.job
    discard(entry)
    job?.onLost(cause)
  }
  worker.on('message', (reply: WorkerReply) => {
    const job = entry.job
    if (job === undefined || reply.id !== job.id) return
    job.onReply(reply)
  })
  worker.on('error', (error: unknown) => lost(error))
  worker.on('exit', (code) => lost(new Error(`the worker exited${code === 0 ? '' : ` with code ${code}`} before reporting a result`)))
  return entry
}

/** Returns a worker that finished its job cleanly to the idle pool, or terminates it when the pool already holds `cap`. */
function release(entry: Pooled, cap: number): void {
  if (entry.dead) return
  const list = idle.get(entry.key) ?? []
  if (list.length >= cap) {
    discard(entry)
    return
  }
  entry.worker.unref()
  entry.idleTimer = setTimeout(() => discard(entry), IDLE_TIMEOUT_MS)
  entry.idleTimer.unref()
  list.push(entry)
  idle.set(entry.key, list)
}

/**
 * Runs one task on a pooled worker and resolves with its result. A clean outcome, a result or a JS error thrown by the
 * task, returns the worker to the pool. An abort (timeout or another task's failure) terminates the worker it runs on.
 */
/** The FCT_E172 error of a failed task, with the index and module the caller needs to find it. */
function taskFailed(index: number, href: string, cause: unknown): FactoriaError {
  return new FactoriaError('FCT_E172', `Turbine task failed at index ${index}: ${cause instanceof Error ? cause.message : String(cause)}`, {
    cause,
    meta: { index, module: href },
    expose: false,
  })
}

function runTask(task: ConcurrentTask, options: ConcurrentOptions, maxThreads: number, index: number, abort: { readonly signal: Promise<never> }): Promise<unknown> {
  const href = hrefOf(task.module)
  return new Promise<unknown>((resolve, reject) => {
    const entry = acquire(poolKey(options.resourceLimits), options.resourceLimits)
    const job: Job = {
      id: ++nextJobId,
      onReply(reply) {
        entry.job = undefined
        if (reply.ok) resolve(reply.result)
        else reject(taskFailed(index, href, new Error(reply.message ?? 'task failed', { cause: reply.stack })))
        release(entry, maxThreads)
      },
      onLost(cause) {
        reject(taskFailed(index, href, cause))
      },
    }
    entry.job = job
    try {
      // The worker is a `worker_threads` Worker, which takes no target origin: that rule is for browser windows.
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      entry.worker.postMessage({ id: job.id, href, exportName: task.export ?? 'default', args: task.args ?? [] })
    } catch (error) {
      // Nothing ran, so the worker is still clean: it goes back to the pool before the error reaches the caller.
      entry.job = undefined
      release(entry, maxThreads)
      throw error
    }
    // Another task failed or the timeout ran out: a job still on this worker is aborted, and the worker is terminated.
    abort.signal.catch((error: unknown) => {
      if (entry.job !== job) return
      discard(entry)
      reject(error instanceof Error ? error : new Error(String(error)))
    })
  })
}

/**
 * Runs CPU-bound tasks on a pool of worker threads in the current process and resolves with their results in input
 * order. At most `maxThreads` threads run at once. Workers are reused across tasks and calls: an idle worker stays for a
 * few seconds, then exits, and it never keeps the process alive. The first failure rejects with FCT_E172 (the failing
 * `index` in its meta) and terminates the rest; so does `timeoutMs`. Works with or without Turbine.
 * @throws FactoriaError FCT_E168 when more than 1024 tasks are given.
 */
export async function concurrently<T = unknown>(tasks: readonly ConcurrentTask[], options: ConcurrentOptions = {}): Promise<T[]> {
  if (tasks.length > MAX_TASKS) {
    throw new FactoriaError('FCT_E168', `concurrently() takes at most ${MAX_TASKS} tasks per call, got ${tasks.length}.`)
  }
  const maxThreads = options.maxThreads ?? Math.min(4, availableParallelism())
  if (!Number.isInteger(maxThreads) || maxThreads < 1) {
    throw new FactoriaError('FCT_E168', `maxThreads must be a whole number of at least 1, got ${String(maxThreads)}.`)
  }
  const results: T[] = Array.from({ length: tasks.length }) as T[]
  let rejectAbort!: (error: unknown) => void
  const abort = { signal: new Promise<never>((_, reject) => (rejectAbort = reject)) }
  abort.signal.catch(() => undefined)

  let timer: ReturnType<typeof setTimeout> | undefined
  if (options.timeoutMs !== undefined) {
    timer = setTimeout(() => {
      rejectAbort(new FactoriaError('FCT_E172', `Turbine tasks did not finish within ${options.timeoutMs} ms.`, { meta: { timeoutMs: options.timeoutMs } }))
    }, options.timeoutMs)
  }

  let next = 0
  // A failing task rejects the shared abort signal: every other running worker is terminated and no lane starts another.
  const lane = async (): Promise<void> => {
    while (next < tasks.length) {
      const index = next++
      try {
        results[index] = (await runTask(tasks[index]!, options, maxThreads, index, abort)) as T
      } catch (error) {
        rejectAbort(error)
        throw error
      }
    }
  }

  try {
    await Promise.race([Promise.all(Array.from({ length: Math.min(maxThreads, tasks.length) }, lane)), abort.signal])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    // Settling the abort promise is what terminates any worker still running; it is harmless once nothing is left.
    rejectAbort(new Error('concurrently finished'))
  }
  return results
}
