import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { FactoriaError, createLogger, createRequestContext, currentActor, currentContext, runWithContext, sleep } from '@factoria-js/core'
import type { Actor, Container, Logger } from '@factoria-js/core'
import { DEFAULT_QUEUE } from './contracts.ts'
import type { DispatchOptions, Job, JobContext, Queue, QueueDriver, QueueStats, ReservedJob, WorkOptions, WorkResult } from './contracts.ts'

export interface QueueOptions {
  /** A storage driver, or `'sync'` to run every job inline at dispatch time (tests, local dev). */
  readonly driver: QueueDriver | 'sync'
  /** Jobs known to workers by name. Dispatching a job registers it as well. */
  readonly jobs?: readonly Job<never>[]
  /** Identifies this worker in `reserved_by`. */
  readonly workerId?: string
  readonly now?: () => number
  /** App DI container; when given, every attempt runs inside `container.run()` so `inject()` works in handlers. */
  readonly container?: Container
  /** Base logger used to build `JobContext.logger` (child bound with `{ job, jobId }`). */
  readonly logger?: Logger
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/**
 * Runs one attempt, aborting the context signal and rejecting when `timeoutMs` elapses. The handler
 * runs in a new request context per attempt (and inside `container.run()` when a container is given)
 * whose actor is the dispatcher's, so `currentActor()` answers as it did at dispatch, `inject()`
 * resolves services, and `memo()` caches per attempt, never across jobs.
 *
 * `inherited` is the dispatcher's locals, given only by the sync driver: the job runs inline for that
 * request, so it must see what the request set (the tenant, for one). Each attempt gets its own copy,
 * without the memo cache. Database jobs pass nothing: they run in a worker, for whoever dispatched
 * them, and start empty (tenancy's `runAsTenant` restores the tenant there).
 */
async function runHandler(
  job: Job<never>,
  payload: unknown,
  base: Omit<JobContext, 'signal'>,
  container: Container | undefined,
  inherited?: ReadonlyMap<string | symbol, unknown>,
): Promise<void> {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  try {
    const context = createRequestContext({ ...(inherited === undefined ? {} : { locals: inherited }), ...(base.actor === undefined ? {} : { actor: base.actor }) })
    const invoke = () => runWithContext(context, () => Promise.resolve(job.handler(payload as never, { ...base, signal: controller.signal })))
    const run = container === undefined ? invoke() : container.run(invoke)
    if (job.timeoutMs === undefined) {
      await run
      return
    }
    const limit = job.timeoutMs
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // Reject first: a handler that returns normally when aborted must still count as timed out.
        reject(new Error(`Job "${job.name}" timed out after ${limit} ms`))
        controller.abort()
      }, limit)
    })
    await Promise.race([run, timeout])
  } finally {
    clearTimeout(timer)
  }
}

function failure(job: Job<never>, attempts: number, cause: Error): FactoriaError {
  return new FactoriaError('FCT_E100', `Job "${job.name}" failed after ${attempts} attempt(s): ${cause.message}`, {
    meta: { job: job.name, attempts },
    expose: false,
    cause,
  })
}

/** The sync driver: runs every attempt inline and throws FCT_E100 when they are exhausted. */
async function dispatchSync(
  job: Job<never>,
  payload: unknown,
  queue: string,
  actor: Actor | undefined,
  container: Container | undefined,
  jobLogger: Logger,
): Promise<void> {
  // Captured once at dispatch: every attempt starts from the request's locals as they were then.
  const inherited = new Map(currentContext()?.locals ?? [])
  let last: Error = new Error('unreachable')
  for (let attempt = 1; attempt <= job.retries + 1; attempt++) {
    try {
      await runHandler(job, payload, { attempt, jobId: null, queue, logger: jobLogger, ...(actor === undefined ? {} : { actor }) }, container, inherited)
      return
    } catch (error) {
      last = asError(error)
    }
  }
  throw failure(job, job.retries + 1, last)
}

/** Builds a queue over a driver. The worker loop lives here; drivers only store rows. */
export function createQueue(options: QueueOptions): Queue {
  const registry = new Map<string, Job<never>>()
  const now = options.now ?? Date.now
  const workerId = options.workerId ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`
  const driver = options.driver === 'sync' ? undefined : options.driver
  const container = options.container
  const baseLogger = options.logger ?? createLogger()
  const register = (...jobs: readonly Job<never>[]): void => {
    for (const job of jobs) registry.set(job.name, job)
  }
  register(...(options.jobs ?? []))

  function requireDriver(): QueueDriver {
    if (driver === undefined) throw new FactoriaError('FCT_E101', 'The sync queue driver has no stored jobs.', { meta: {}, expose: false, cause: new Error('sync driver') })
    return driver
  }

  async function processJob(reserved: ReservedJob, active: QueueDriver): Promise<'done' | 'retried' | 'failed'> {
    const job = registry.get(reserved.name)
    if (job === undefined) {
      await active.fail(
        reserved,
        new FactoriaError('FCT_E101', `Unknown job "${reserved.name}": it is not registered with this queue.`, {
          meta: { job: reserved.name },
          expose: false,
          cause: new Error('unregistered job'),
        }),
      )
      return 'failed'
    }
    const attempt = reserved.attempts + 1
    const jobLogger = baseLogger.child({ job: job.name, jobId: reserved.id })
    try {
      await runHandler(
        job,
        reserved.payload,
        { attempt, jobId: reserved.id, queue: reserved.queue, logger: jobLogger, ...(reserved.actor === undefined ? {} : { actor: reserved.actor }) },
        container,
      )
      await active.complete(reserved)
      return 'done'
    } catch (error) {
      const cause = asError(error)
      if (attempt > job.retries) {
        await active.fail(reserved, failure(job, attempt, cause))
        return 'failed'
      }
      const delay = job.backoff[Math.min(attempt - 1, job.backoff.length - 1)] ?? 0
      await active.release(reserved, now() + delay)
      return 'retried'
    }
  }

  return {
    register,

    async dispatch<P>(job: Job<P>, payload: P, dispatchOptions: DispatchOptions = {}): Promise<void> {
      const target = job as unknown as Job<never>
      registry.set(job.name, target)
      const queue = dispatchOptions.queue ?? job.queue
      const actor = currentActor()
      if (driver === undefined) {
        const jobLogger = baseLogger.child({ job: job.name, jobId: null })
        return dispatchSync(target, payload, queue, actor, container, jobLogger)
      }
      // `undefined` (a job without payload) is stored as null; functions and symbols are rejected.
      const serialised = JSON.stringify(payload ?? null)
      if (serialised === undefined) throw new TypeError(`Job "${job.name}": payload must be JSON-serialisable.`)
      await driver.push({
        name: job.name,
        queue,
        payload: JSON.parse(serialised) as unknown,
        availableAt: now() + (dispatchOptions.delayMs ?? 0),
        transaction: dispatchOptions.transaction,
        actor,
      })
    },

    async work(workOptions: WorkOptions = {}): Promise<WorkResult> {
      if (driver === undefined) return { processed: 0, failed: 0 }
      const queues = (workOptions.queue ?? DEFAULT_QUEUE).split(',').map((name) => name.trim()).filter((name) => name !== '')
      const pollMs = workOptions.pollMs ?? 500
      const limit = workOptions.once === true ? 1 : (workOptions.maxJobs ?? Number.POSITIVE_INFINITY)
      let processed = 0
      let failed = 0
      while (processed < limit && workOptions.signal?.aborted !== true) {
        let reserved: ReservedJob | null = null
        for (const name of queues) {
          reserved = await driver.reserve(name, workerId, now())
          if (reserved !== null) break
        }
        if (reserved === null) {
          if (workOptions.once === true) break
          await sleep(pollMs, { signal: workOptions.signal })
          continue
        }
        const outcome = await processJob(reserved, driver)
        processed++
        if (outcome === 'failed') failed++
      }
      return { processed, failed }
    },

    failed: () => (driver === undefined ? Promise.resolve([]) : driver.failed()),

    async retry(id: string | number | 'all'): Promise<number> {
      const active = requireDriver()
      if (id !== 'all') return (await active.retryFailed(id)) ? 1 : 0
      let count = 0
      for (const entry of await active.failed()) if (await active.retryFailed(entry.id)) count++
      return count
    },

    size: (queue = DEFAULT_QUEUE) => (driver === undefined ? Promise.resolve(0) : driver.size(queue)),

    stats: (queue?: string): Promise<QueueStats> => {
      if (driver === undefined || driver.stats === undefined) return Promise.resolve({ waiting: 0, delayed: 0, running: 0, failed: 0 })
      return driver.stats(queue, now())
    },

    cancel: (id: string | number): Promise<boolean> => {
      if (driver === undefined || driver.cancel === undefined) return Promise.resolve(false)
      return driver.cancel(id, now())
    },
  }
}
