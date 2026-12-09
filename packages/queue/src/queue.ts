import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { FactoriaError, TRACING_CHANNELS, createLogger, createRequestContext, currentActor, currentContext, disposeRequestContext, runWithContext, sleep, traceAsync, traceCarrier, withTraceCarrier } from '@factoria-js/core'
import type { Actor, Container, Logger } from '@factoria-js/core'
import { DEFAULT_QUEUE } from './contracts.ts'
import type { ChainStep, DispatchOptions, DispatchResult, FlowEffects, HistoryQuery, Job, JobContext, Queue, QueueDriver, QueueStats, ReservedJob, WorkOptions, WorkResult } from './contracts.ts'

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

/**
 * Thrown by `ctx.waitForSignal` when its signal has not arrived. Internal: `processJob` catches it and parks the job,
 * so it never reaches a handler's caller or a failure record.
 */
class WaitingForSignal extends Error {
  readonly signalName: string
  readonly deadline: number | undefined

  constructor(signalName: string, deadline: number | undefined) {
    super(`waiting for signal "${signalName}"`)
    this.name = 'WaitingForSignal'
    this.signalName = signalName
    this.deadline = deadline
  }
}

/**
 * The `waitForSignal` of one attempt, present only on a driver that stores signals. It returns the stored payload when the
 * signal has arrived. Otherwise it throws `WaitingForSignal`, which parks the job; on a re-run past the deadline without
 * the signal it throws FCT_E145 instead, which is a normal failure that follows the retries.
 */
function signalContext(active: QueueDriver, reserved: ReservedJob, at: () => number): { readonly waitForSignal?: JobContext['waitForSignal'] } {
  if (active.readSignal === undefined || active.readDeadline === undefined) return {}
  const read = active.readSignal.bind(active)
  const readDeadline = active.readDeadline.bind(active)
  return {
    waitForSignal: async <T = unknown>(name: string, options: { readonly timeoutMs?: number } = {}): Promise<T> => {
      const found = await read(reserved.id, name)
      if (!found.none) return found.payload as T
      // A re-run past the deadline of an earlier park, still without the signal, is a timed-out wait.
      const earlier = await readDeadline(reserved.id)
      if (earlier !== undefined && at() >= earlier) {
        throw new FactoriaError('FCT_E145', `The job waited for signal "${name}" past its deadline without receiving it.`, { meta: { job: reserved.name, signal: name }, expose: false })
      }
      throw new WaitingForSignal(name, options.timeoutMs === undefined ? undefined : at() + options.timeoutMs)
    },
  }
}

/**
 * Parks a job that is waiting for a signal. A timed wait becomes runnable at its deadline (so the re-run can time out);
 * a wait without a timeout is parked far in the future, and the signal makes it runnable. The attempt is refunded either way.
 */
async function parkOrRelease(active: QueueDriver, reserved: ReservedJob, deadline: number | undefined, at: () => number): Promise<void> {
  const availableAt = deadline ?? at() + FAR_FUTURE_MS
  if (active.parkJob !== undefined) {
    await active.parkJob(reserved, availableAt, deadline)
    return
  }
  await active.release(reserved, availableAt, { refund: true })
}

/** How long a wait without a timeout keeps a job parked: effectively until its signal arrives. */
const FAR_FUTURE_MS = 365 * 24 * 60 * 60 * 1000

/** A chain's stored state: the steps still to run, and the catch to run if one fails for good. */
interface ChainState {
  readonly steps: readonly { readonly name: string; readonly queue: string; readonly payload: unknown; readonly availableAt: number; readonly options?: unknown }[]
  readonly catch: { readonly name: string; readonly queue: string; readonly payload: unknown } | null
}

function readChain(reserved: ReservedJob): ChainState | undefined {
  if (reserved.chain === undefined) return undefined
  return JSON.parse(reserved.chain) as ChainState
}

/** On success: the next step of the chain, carrying the steps after it. Undefined when the job is not in a chain. */
function chainAfterSuccess(reserved: ReservedJob, at: number): FlowEffects | undefined {
  const state = readChain(reserved)
  const next = state?.steps[0]
  if (state === undefined || next === undefined) return undefined
  const rest: ChainState = { steps: state.steps.slice(1), catch: state.catch }
  const restJson = rest.steps.length === 0 && rest.catch === null ? undefined : JSON.stringify(rest)
  return { next: { name: next.name, queue: next.queue, payload: next.payload, availableAt: Math.max(at, next.availableAt), chain: restJson } }
}

/** Refuses chain and batch on a driver without `features: true`. A rejection, so callers `await` or `catch` it. */
function flowsRefused(): Promise<never> {
  return Promise.reject(new FactoriaError('FCT_E144', 'chain and batch need features: true on the database driver.', { meta: {} }))
}

/** A callback as stored data: its job name and queue, and the payload it runs with. */
function callbackOf(callback: { readonly job: Job<never>; readonly payload?: unknown } | undefined): { readonly name: string; readonly queue: string; readonly payload: unknown } | undefined {
  return callback === undefined ? undefined : { name: callback.job.name, queue: callback.job.queue, payload: callback.payload ?? null }
}

/** Merges a job's chain effect with its batch counter update, so the driver applies both in one transaction. */
function flowOf(reserved: ReservedJob, outcome: 'completed' | 'failed', at: number, cause?: Error): FlowEffects | undefined {
  const chainEffect = outcome === 'completed' ? chainAfterSuccess(reserved, at) : cause === undefined ? undefined : chainAfterFailure(reserved, cause)
  if (reserved.batchId === undefined && chainEffect === undefined) return undefined
  return { ...chainEffect, batch: reserved.batchId === undefined ? undefined : { id: reserved.batchId, failed: outcome === 'failed' } }
}

/** On a final failure: the chain's catch, dispatched with `{ failedJob, error }` merged into its payload. */
function chainAfterFailure(reserved: ReservedJob, cause: Error): FlowEffects | undefined {
  const state = readChain(reserved)
  if (state?.catch === null || state?.catch === undefined) return undefined
  const base = typeof state.catch.payload === 'object' && state.catch.payload !== null && !Array.isArray(state.catch.payload) ? (state.catch.payload as Record<string, unknown>) : {}
  return { catch: { name: state.catch.name, queue: state.catch.queue, payload: { ...base, failedJob: reserved.name, error: cause.message } } }
}

/** How long a throttled job waits before the worker offers it again. Short enough that a freed slot is picked up quickly. */
const THROTTLE_RETRY_MS = 250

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
  let timedOut = false
  const context = createRequestContext({ ...(inherited === undefined ? {} : { locals: inherited }), ...(base.actor === undefined ? {} : { actor: base.actor }) })
  // A failing disposer is logged, never thrown: the attempt's outcome must not change.
  const dispose = (): Promise<void> =>
    disposeRequestContext(context).catch((error: unknown) => {
      base.logger.error({ requestId: context.requestId, err: error }, 'Disposing the job context failed')
    })
  let settled: Promise<void> = Promise.resolve()
  try {
    const invoke = () => runWithContext(context, () => Promise.resolve(job.handler(payload as never, { ...base, signal: controller.signal })))
    const run = container === undefined ? invoke() : container.run(invoke)
    // Settles when the handler does, even after a timeout has already returned from this attempt.
    settled = run.then(() => undefined, () => undefined)
    if (job.timeoutMs === undefined) {
      await run
      return
    }
    const limit = job.timeoutMs
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        // Reject first: a handler that returns normally when aborted must still count as timed out.
        reject(new Error(`Job "${job.name}" timed out after ${limit} ms`))
        controller.abort()
      }, limit)
    })
    await Promise.race([run, timeout])
  } finally {
    clearTimeout(timer)
    // After a timeout the handler may still be running and using its context: dispose only once it has settled.
    if (timedOut) void settled.then(dispose)
    else await dispose()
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
      await traceAsync(TRACING_CHANNELS.jobProcess, { job: job.name, queue, id: null, attempt }, () =>
        runHandler(job, payload, { attempt, jobId: null, queue, logger: jobLogger, ...(actor === undefined ? {} : { actor }) }, container, inherited),
      )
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

  async function processJob(reserved: ReservedJob, active: QueueDriver): Promise<'done' | 'retried' | 'failed' | 'throttled' | 'parked'> {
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
    if ((job.concurrency !== undefined || job.rateLimit !== undefined) && active.admit !== undefined) {
      const admitted = await active.admit(reserved, { concurrency: job.concurrency, rateLimit: job.rateLimit }, now())
      if (!admitted) {
        // Waits for the next window or a free slot. The attempt the reserve counted is refunded: a throttled job did not run.
        await active.release(reserved, now() + THROTTLE_RETRY_MS, { refund: true })
        return 'throttled'
      }
    }
    const attempt = reserved.attempts + 1
    const jobLogger = baseLogger.child({ job: job.name, jobId: reserved.id })
    try {
      await withTraceCarrier(reserved.trace, () =>
        traceAsync(TRACING_CHANNELS.jobProcess, { job: job.name, queue: reserved.queue, id: reserved.id, attempt }, () =>
          runHandler(
            job,
            reserved.payload,
            { attempt, jobId: reserved.id, queue: reserved.queue, logger: jobLogger, ...(reserved.actor === undefined ? {} : { actor: reserved.actor }), ...signalContext(active, reserved, now) },
            container,
          ),
        ),
      )
      await active.complete(reserved, flowOf(reserved, 'completed', now()))
      return 'done'
    } catch (error) {
      if (error instanceof WaitingForSignal) {
        // Parked, not failed: the attempt is refunded, and the job runs again when its signal arrives (or at its deadline).
        const deadline = error.deadline
        await parkOrRelease(active, reserved, deadline, now)
        return 'parked'
      }
      const cause = asError(error)
      if (attempt > job.retries) {
        await active.fail(reserved, failure(job, attempt, cause), flowOf(reserved, 'failed', now(), cause))
        return 'failed'
      }
      const delay = job.backoff[Math.min(attempt - 1, job.backoff.length - 1)] ?? 0
      await active.release(reserved, now() + delay)
      return 'retried'
    }
  }

  /**
   * The worker loop with `concurrency` jobs in flight. It reserves while a slot is free, waits for whichever job
   * finishes first, and counts reserved jobs (never more than the limit). An abort stops new reservations and
   * waits for the jobs already running. With nothing running and nothing reserved it sleeps `pollMs`.
   */
  async function workConcurrently(active: QueueDriver, workOptions: WorkOptions, concurrency: number): Promise<WorkResult> {
    const queues = (workOptions.queue ?? DEFAULT_QUEUE).split(',').map((name) => name.trim()).filter((name) => name !== '')
    const pollMs = workOptions.pollMs ?? 500
    const limit = workOptions.once === true ? 1 : (workOptions.maxJobs ?? Number.POSITIVE_INFINITY)
    // A slot records its own outcome once, when its job ends; a crash counts as a failure and the loop goes on.
    const inFlight = new Set<Promise<void>>()
    let reservedCount = 0
    let processed = 0
    let failed = 0
    const start = (reserved: ReservedJob): void => {
      const slot: Promise<void> = processJob(reserved, active)
        .catch((): 'failed' => 'failed')
        .then((outcome) => {
          inFlight.delete(slot)
          // A throttled or parked job did not run, so it is neither processed nor failed.
          if (outcome === 'throttled' || outcome === 'parked') return
          processed++
          if (outcome === 'failed') failed++
        })
      inFlight.add(slot)
    }
    while (reservedCount < limit && workOptions.signal?.aborted !== true) {
      if (inFlight.size >= concurrency) {
        await Promise.race(inFlight)
        continue
      }
      let reserved: ReservedJob | null = null
      for (const name of queues) {
        reserved = await active.reserve(name, workerId, now())
        if (reserved !== null) break
      }
      if (reserved === null) {
        if (inFlight.size === 0) {
          if (workOptions.once === true) break
          await sleep(pollMs, { signal: workOptions.signal })
        } else {
          await Promise.race(inFlight)
        }
        continue
      }
      reservedCount++
      start(reserved)
    }
    await Promise.all(inFlight)
    return { processed, failed }
  }

  /**
   * Stores a chain or a batch: validates every step (its job must be registered, or passed as a Job, and the payload
   * must serialise), then writes the batch row and all step rows in one transaction through `pushFlow`. A chain stores its
   * remaining steps in the first step's row, so each completion can dispatch the next. The catch callback, when given,
   * runs with `{ failedJob, error }` if a step fails for good.
   */
  function dispatchFlow(steps: readonly ChainStep[], catchCallback: { readonly job: Job<never>; readonly payload?: unknown } | undefined, batch: { readonly id: string; readonly name?: string; readonly then?: { readonly job: Job<never>; readonly payload?: unknown }; readonly finally?: { readonly job: Job<never>; readonly payload?: unknown }; readonly allowFailures?: boolean } | undefined): Promise<DispatchResult> {
    const active = requireDriver()
    if (steps.length === 0) throw new FactoriaError('FCT_E144', 'A chain or batch needs at least one step.', { meta: {} })
    // Callback jobs are dispatched later by the driver, from stored names: register them now, so workers can run them.
    for (const callback of [catchCallback, batch?.then, batch?.finally]) if (callback !== undefined) registry.set(callback.job.name, callback.job as unknown as Job<never>)
    const rows = steps.map((step) => {
      const job = step.job as unknown as Job<never>
      registry.set(job.name, job)
      const serialised = JSON.stringify(step.payload ?? null)
      if (serialised === undefined) throw new TypeError(`Job "${job.name}": payload must be JSON-serialisable.`)
      const queue = step.options?.queue ?? job.queue
      return { name: job.name, queue, payload: JSON.parse(serialised) as unknown, availableAt: now() + (step.options?.delayMs ?? 0), options: step.options }
    })
    // A chain stores, on each row, the steps after it plus the chain's catch (as one JSON object). A batch has no chain.
    const pushSteps = rows.map((row, index) => {
      const remaining = rows.slice(index + 1)
      const chainState = batch === undefined && (remaining.length > 0 || catchCallback !== undefined)
        ? JSON.stringify({ steps: remaining, catch: callbackOf(catchCallback) ?? null })
        : undefined
      return { name: row.name, queue: row.queue, payload: row.payload, availableAt: row.availableAt, chain: chainState }
    })
    // The public option is named `then`, as the brief requires, so this object carries a `then` key on purpose.
    // oxlint-disable-next-line unicorn/no-thenable
    const batchInput = batch === undefined
      ? undefined
      // oxlint-disable-next-line unicorn/no-thenable
      : { id: batch.id, name: batch.name, total: rows.length, options: { then: callbackOf(batch.then), catch: callbackOf(catchCallback), finally: callbackOf(batch.finally), allowFailures: batch.allowFailures } }
    if (active.pushFlow === undefined) throw new FactoriaError('FCT_E144', 'chain and batch need features: true on the database driver.', { meta: {} })
    return active.pushFlow(pushSteps, batchInput)
  }

  return {
    register,

    async dispatch<P>(job: Job<P>, payload: P, dispatchOptions: DispatchOptions = {}): Promise<DispatchResult | void> {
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
      const carrier = traceCarrier()
      if (serialised === undefined) throw new TypeError(`Job "${job.name}": payload must be JSON-serialisable.`)
      return driver.push({
        name: job.name,
        queue,
        payload: JSON.parse(serialised) as unknown,
        availableAt: now() + (dispatchOptions.delayMs ?? 0),
        transaction: dispatchOptions.transaction,
        actor,
        priority: dispatchOptions.priority,
        unique: dispatchOptions.unique,
        debounce: dispatchOptions.debounce,
        ...(carrier === undefined ? {} : { trace: carrier }),
      })
    },

    chain: (steps, chainOptions = {}) => (driver?.pushFlow === undefined ? flowsRefused() : dispatchFlow(steps, chainOptions.catch, undefined)),

    batch: async (steps, batchOptions = {}) => {
      if (driver?.pushFlow === undefined) return flowsRefused()
      const id = randomUUID()
      // oxlint-disable-next-line unicorn/no-thenable -- the public `then` option of batch(), per the brief
      await dispatchFlow(steps, batchOptions.catch, { id, name: batchOptions.name, then: batchOptions.then, finally: batchOptions.finally, allowFailures: batchOptions.allowFailures })
      return { id, total: steps.length }
    },

    findBatch: driver?.findBatch === undefined ? undefined : (id) => driver.findBatch?.(id) ?? Promise.resolve(undefined),

    cancelBatch: driver?.cancelBatch === undefined ? undefined : (id) => driver.cancelBatch?.(id, now()) ?? Promise.resolve(0),

    signal: driver?.sendSignal === undefined ? undefined : (jobId, name, payload) => driver.sendSignal?.(jobId, name, payload, now()) ?? Promise.resolve(false),

    async work(workOptions: WorkOptions = {}): Promise<WorkResult> {
      if (driver === undefined) return { processed: 0, failed: 0 }
      const concurrency = workOptions.concurrency ?? 1
      if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 256) throw new RangeError('work() concurrency must be a whole number from 1 to 256.')
      if (concurrency > 1) return workConcurrently(driver, workOptions, concurrency)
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
        if (outcome === 'parked') continue
        if (outcome === 'throttled') {
          // Not processed: it did not run. Wait a moment so the loop does not spin on a throttled job.
          await sleep(THROTTLE_RETRY_MS, { signal: workOptions.signal })
          continue
        }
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

    ...(driver?.history === undefined ? {} : { history: (query: HistoryQuery = {}) => driver.history?.(query) ?? Promise.resolve([]) }),
    ...(driver?.pruneHistory === undefined ? {} : { prune: (olderThanMs?: number) => driver.pruneHistory?.(olderThanMs, now()) ?? Promise.resolve(0) }),
  }
}
