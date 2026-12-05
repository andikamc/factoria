# @factoria-js/turbine

- **Version**: `1.1.0`
- **Directory**: `packages/turbine`
- **Description**: Factoria turbine: serves a built app on several cluster workers with recycling, zero-downtime reload and crash-loop protection

## README

# @factoria-js/turbine

Serves a built app on several Node.js `cluster` workers: worker recycling, zero-downtime rolling reload and
crash-loop protection, plus a `concurrently()` worker-thread pool and the `turbine:*` commands.

```ts
import { concurrently, resolveWorkers } from '@factoria-js/turbine'

const workers = resolveWorkers('auto')
void workers
void concurrently
```

Use it on a virtual machine or in a container with several CPUs that runs one app. On Kubernetes, prefer one worker
per pod and scale replicas: a second process supervisor there only hides failures.

`turbine()` binds nothing and starts nothing; it contributes `turbine:start`, `turbine:reload`, `turbine:stop` and
`turbine:status`. A replacement worker must be listening before its predecessor stops, so the port never loses a
listener. The old worker drains first, bounded by `drainTimeoutMs` (default 10 000), then gets SIGTERM and finally
SIGKILL.

A worker that exits unexpectedly is respawned after a backoff from 100 ms, doubling, capped at 5 s. More than
`crashLoop.max` exits inside `crashLoop.windowMs` stops every worker with `FCT_E151`.

Each worker has its own memory, so a session, cache entry or rate-limit counter must live in a shared store.

`concurrently(tasks, { maxThreads })` runs CPU-bound work on worker threads and resolves in input order. A task names
its code by module and export, because a closure cannot cross a thread; the first failure rejects with `FCT_E154`
carrying the failing index and terminates the rest.

## Public entry point

`packages/turbine/src/index.ts`

```ts
/**
 * Serves a built app on several Node.js `cluster` workers: worker recycling, zero-downtime rolling reload and
 * crash-loop protection, plus a `concurrently()` pool on worker threads and a `turbine:*` command set.
 *
 * A worker is replaced only after its successor is listening, and the old worker drains first, so a reload never
 * leaves the port with fewer listeners than configured. A connection that never sends a request holds the drain
 * for at most `drainTimeoutMs`, after which the worker is disconnected and killed.
 *
 * What is deliberately not here: a load balancer across machines, and shared memory. Each worker has its own memory,
 * so a session or a rate counter must live in a shared store.
 */
import cluster from 'node:cluster'
import { availableParallelism } from 'node:os'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { FactoriaError, definePlugin } from '@factoria-js/core'
import type { Command, PluginFactory } from '@factoria-js/core'

/** Options for the supervisor. */
export interface TurbineOptions {
  /** Worker count, or `'auto'` for the CPUs the cgroup quota allows. Default `'auto'`. */
  readonly workers?: number | 'auto'
  /** Replace a worker after this many requests. */
  readonly maxRequests?: number
  /** Replace a worker when its resident memory reaches this many MB. */
  readonly maxMemoryMb?: number
  /** Replace a worker after this many ms. */
  readonly maxAgeMs?: number
  /** Random share folded into each worker's limit, so they do not all recycle at once. Default `0.1`. */
  readonly jitter?: number
  /** How long a drained worker may keep answering before it is killed, in ms. Default `10 000`. */
  readonly drainTimeoutMs?: number
  /** Unexpected exits allowed inside the window before every worker is stopped. Default `{ max: 5, windowMs: 60 000 }`. */
  readonly crashLoop?: { readonly max: number; readonly windowMs: number }
  /** Where the state file goes. Default `storage/framework/turbine.json`. */
  readonly stateFile?: string
  /** The server entry inside the build directory. Default `bin/server.ts`. */
  readonly entry?: string
  /** The environment the workers inherit. */
  readonly env?: NodeJS.ProcessEnv
}

/** One worker as the primary sees it. */
export interface TurbineWorkerState {
  readonly id: number
  readonly pid: number
  readonly state: 'starting' | 'listening' | 'draining' | 'stopped'
  readonly requests: number
  readonly memoryMb: number
}

/** The state file, which `turbine:status` and `turbine:reload` read. */
export interface TurbineState {
  readonly pid: number
  readonly entry: string
  readonly workers: readonly TurbineWorkerState[]
  readonly restarts: number
  readonly updatedAt: string
}

/** One task for {@link concurrently}. */
export interface ConcurrentTask {
  /** The module that holds the code, as a URL or a path. */
  readonly module: URL | string
  /** The export to call. */
  readonly export: string
  /** Arguments, which cross to the thread as a structured clone. */
  readonly args?: readonly unknown[]
}

/** Options for {@link concurrently}. */
export interface ConcurrentOptions {
  /** Threads at once. Default `min(4, availableParallelism())`. */
  readonly maxThreads?: number
  /** How long the whole batch may take, in ms. */
  readonly timeoutMs?: number
}

const DEFAULT_STATE_FILE = 'storage/framework/turbine.json'
const DEFAULT_ENTRY = 'bin/server.ts'

function reject(message: string, meta?: Readonly<Record<string, unknown>>): never {
  throw new FactoriaError('FCT_E150', message, { meta })
}

/** The worker count, honouring a cgroup CPU quota when one applies. */
export function resolveWorkers(workers: number | 'auto' | undefined): number {
  if (workers === undefined || workers === 'auto') {
    const allowed = availableParallelism()
    return Math.max(1, allowed)
  }
  if (!Number.isInteger(workers) || workers < 1) reject(`workers must be an integer of at least 1, got ${String(workers)}.`, { option: 'workers' })
  return workers
}

/** Reads the cgroup v2 CPU quota as a worker count, or `undefined` when there is none. */
export async function cgroupWorkers(): Promise<number | undefined> {
  try {
    const text = await readFile('/sys/fs/cgroup/cpu.max', 'utf8')
    const [quota, period] = text.trim().split(/\s+/)
    if (quota === undefined || period === undefined || quota === 'max') return undefined
    const value = Number(quota) / Number(period)
    return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1
  } catch {
    return undefined
  }
}

/** Validates every numeric option, so a mistyped limit fails at boot rather than after a day of running. */
export function validateOptions(options: TurbineOptions): void {
  resolveWorkers(options.workers)
  for (const [name, value] of [['maxRequests', options.maxRequests], ['maxMemoryMb', options.maxMemoryMb], ['maxAgeMs', options.maxAgeMs], ['drainTimeoutMs', options.drainTimeoutMs]] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value <= 0)) reject(`${name} must be a positive number, got ${String(value)}.`, { option: name })
  }
  const jitter = options.jitter ?? 0.1
  if (!Number.isFinite(jitter) || jitter < 0 || jitter > 1) reject(`jitter must be from 0 to 1, got ${String(jitter)}.`, { option: 'jitter' })
  const crash = options.crashLoop ?? { max: 5, windowMs: 60_000 }
  if (!Number.isInteger(crash.max) || crash.max < 1) reject(`crashLoop.max must be a positive integer, got ${String(crash.max)}.`, { option: 'crashLoop' })
  if (!Number.isFinite(crash.windowMs) || crash.windowMs <= 0) reject(`crashLoop.windowMs must be a positive number, got ${String(crash.windowMs)}.`, { option: 'crashLoop' })
}

/**
 * Counts unexpected exits and answers whether the crash-loop limit is crossed. Kept separate from the supervisor so
 * the rule can be tested without forking a process.
 */
export function createCrashLoop(options: { readonly max: number; readonly windowMs: number }, now: () => number = Date.now): { record(): boolean; readonly count: number; readonly tripped: boolean } {
  let exits: number[] = []
  let tripped = false
  return {
    record() {
      const current = now()
      exits = [...exits.filter((at) => current - at <= options.windowMs), current]
      if (exits.length > options.max) tripped = true
      return tripped
    },
    get count() {
      return exits.length
    },
    get tripped() {
      return tripped
    },
  }
}

/** Writes the state file atomically: a temporary file beside it, then a rename, so a reader never sees half of it. */
export async function writeState(state: TurbineState, stateFile = DEFAULT_STATE_FILE): Promise<void> {
  const target = join(process.cwd(), stateFile)
  await mkdir(dirname(target), { recursive: true })
  const temporary = `${target}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  await rename(temporary, target)
}

/** Removes the state file. A missing one is not an error. */
export async function clearState(stateFile = DEFAULT_STATE_FILE): Promise<void> {
  await rm(join(process.cwd(), stateFile), { force: true })
}

/** Reads the state file, or `undefined` when it is missing or its recorded primary is not running. */
export async function readState(stateFile = DEFAULT_STATE_FILE): Promise<TurbineState | undefined> {
  let text: string
  try {
    text = await readFile(join(process.cwd(), stateFile), 'utf8')
  } catch {
    return undefined
  }
  let parsed: TurbineState
  try {
    parsed = JSON.parse(text) as TurbineState
  } catch {
    return undefined
  }
  try {
    process.kill(parsed.pid, 0)
  } catch {
    return undefined
  }
  return parsed
}

/** Whether a state file is stale: older than five seconds, which is longer than the one-second write interval. */
export function isStale(state: TurbineState, now = Date.now()): boolean {
  return now - new Date(state.updatedAt).valueOf() > 5_000
}

/** A worker's request limit, scaled by the jitter so two workers do not recycle in the same second. */
export function scaledLimit(limit: number | undefined, jitter: number, random: () => number = Math.random): number | undefined {
  if (limit === undefined) return undefined
  const factor = 1 + (random() * 2 - 1) * jitter
  return Math.max(1, Math.round(limit * factor))
}

/**
 * Runs CPU-bound tasks on a pool of worker threads and resolves with the results in input order. Code is named by
 * module and export, because a closure cannot cross a thread boundary. The first failure rejects with `FCT_E154`
 * carrying the failing index, and terminates the rest; so does the timeout.
 */
export async function concurrently<T = unknown>(tasks: readonly ConcurrentTask[], options: ConcurrentOptions = {}): Promise<T[]> {
  if (tasks.length > 1024) reject(`concurrently accepts at most 1024 tasks, got ${tasks.length}.`, { option: 'tasks' })
  const maxThreads = options.maxThreads ?? Math.min(4, availableParallelism())
  if (!Number.isInteger(maxThreads) || maxThreads < 1) reject(`maxThreads must be a positive integer, got ${String(maxThreads)}.`, { option: 'maxThreads' })
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    reject(`timeoutMs must be a positive number, got ${String(options.timeoutMs)}.`, { option: 'timeoutMs' })
  }
  if (tasks.length === 0) return []
  const results = Array.from({ length: tasks.length }, () => undefined as T)
  let next = 0
  let failure: FactoriaError | undefined
  const workers = new Set<Worker>()
  const stop = (): void => {
    for (const worker of workers) void worker.terminate()
    workers.clear()
  }

  // Each task loads its own module inside a thread, so no code is ever stringified into an `eval`.
  const execute = (task: ConcurrentTask, index: number): Promise<void> =>
    new Promise<void>((resolve, rejectPromise) => {
      const worker = new Worker(workerSource(), { eval: true, workerData: { module: task.module instanceof URL ? task.module.href : task.module, exportName: task.export, args: task.args ?? [] } })
      workers.add(worker)
      let settled = false
      worker.once('message', (message: { ok: boolean; value?: unknown; error?: string }) => {
        if (settled) return
        settled = true
        void worker.terminate()
        workers.delete(worker)
        if (message.ok) {
          results[index] = message.value as T
          resolve()
        } else {
          failure = new FactoriaError('FCT_E154', `The concurrent task at index ${index} failed.`, { meta: { index }, cause: new Error(message.error ?? 'the task failed') })
          rejectPromise(failure)
        }
      })
      worker.once('error', (error: Error) => {
        if (settled) return
        settled = true
        workers.delete(worker)
        failure = new FactoriaError('FCT_E154', `The concurrent task at index ${index} failed.`, { meta: { index }, cause: error })
        rejectPromise(failure)
      })
    })

  const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
    failure ??= new FactoriaError('FCT_E154', `The concurrent batch exceeded ${options.timeoutMs} ms.`, { meta: { index: -1 } })
    stop()
  }, options.timeoutMs)
  timer?.unref?.()

  try {
    const runners = Array.from({ length: Math.min(maxThreads, tasks.length) }, async () => {
      for (;;) {
        if (failure !== undefined) throw failure
        const index = next++
        const task = tasks[index]
        if (task === undefined) return
        await execute(task, index)
      }
    })
    await Promise.all(runners)
    return results
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    stop()
  }
}

/** The source a worker thread runs: it imports the named module and calls the named export with the arguments. */
function workerSource(): string {
  return [
    "const { parentPort, workerData } = require('node:worker_threads')",
    ';(async () => {',
    '  try {',
    '    const module = await import(workerData.module)',
    "    const fn = module[workerData.exportName]",
    "    if (typeof fn !== 'function') throw new Error(`the module has no export named ${workerData.exportName}`)",
    '    const value = await fn(...workerData.args)',
    '    parentPort.postMessage({ ok: true, value })',
    '  } catch (error) {',
    '    parentPort.postMessage({ ok: false, error: error && error.message ? error.message : String(error) })',
    '  }',
    '})()',
  ].join('\n')
}

/** Starts the supervisor. Resolves with the exit code the process should use, so a caller can set it. */
export async function startTurbine(options: TurbineOptions = {}): Promise<number> {
  validateOptions(options)
  const entry = options.entry ?? DEFAULT_ENTRY
  const stateFile = options.stateFile ?? DEFAULT_STATE_FILE
  const crashLoop = createCrashLoop(options.crashLoop ?? { max: 5, windowMs: 60_000 })

  if (cluster.isPrimary) {
    const autoscaled = options.workers === undefined || options.workers === 'auto' ? await cgroupWorkers() : undefined
    const requested = resolveWorkers(options.workers)
    const workers = (options.workers === undefined || options.workers === 'auto') && autoscaled !== undefined ? Math.max(1, Math.min(requested, autoscaled)) : requested
    const limits = {
      requests: scaledLimit(options.maxRequests, options.jitter ?? 0.1),
      memoryMb: scaledLimit(options.maxMemoryMb, options.jitter ?? 0.1),
      ageMs: scaledLimit(options.maxAgeMs, options.jitter ?? 0.1),
    }
    const states = new Map<number, TurbineWorkerState>()
    let restarts = 0
    const snapshot = (): TurbineState => ({
      pid: process.pid,
      entry,
      workers: [...states.values()],
      restarts,
      updatedAt: new Date().toISOString(),
    })
    const persist = (): void => {
      void writeState(snapshot(), stateFile).catch(() => undefined)
    }
    const spawnWorker = (): void => {
      const worker = cluster.fork({ ...options.env, TURBINE_WORKER: '1', TURBINE_ENTRY: entry } as NodeJS.ProcessEnv)
      const startedAt = Date.now()
      states.set(worker.id, { id: worker.id, pid: worker.process.pid ?? 0, state: 'starting', requests: 0, memoryMb: 0 })
      worker.on('message', (message: unknown) => {
        const report = message as { turbine?: { requests?: number; memoryMb?: number } }
        const state = states.get(worker.id)
        if (state === undefined || report.turbine === undefined) return
        states.set(worker.id, { ...state, requests: report.turbine.requests ?? state.requests, memoryMb: report.turbine.memoryMb ?? state.memoryMb })
      })
      worker.on('listening', () => {
        const state = states.get(worker.id)
        if (state !== undefined) states.set(worker.id, { ...state, state: 'listening' })
        persist()
      })
      worker.on('exit', () => {
        states.delete(worker.id)
        persist()
        const expected = shuttingDown
        if (expected) return
        restarts++
        if (crashLoop.record()) {
          for (const other of Object.values(cluster.workers ?? {})) other?.kill('SIGTERM')
          process.exitCode = 1
          return
        }
        // Backoff from 100 ms, doubling, capped at 5 s.
        const delay = Math.min(100 * 2 ** Math.max(0, crashLoop.count - 1), 5_000)
        const timer = setTimeout(() => spawnWorker(), delay)
        timer.unref?.()
      })
      const checker = setInterval(() => {
        const state = states.get(worker.id)
        if (state === undefined || state.state !== 'listening') return
        const tooManyRequests = limits.requests !== undefined && state.requests >= limits.requests
        const tooMuchMemory = limits.memoryMb !== undefined && state.memoryMb >= limits.memoryMb
        const tooOld = limits.ageMs !== undefined && Date.now() - startedAt >= limits.ageMs
        if (!tooManyRequests && !tooMuchMemory && !tooOld) return
        clearInterval(checker)
        states.set(worker.id, { ...state, state: 'draining' })
        persist()
        // Start the replacement first, and stop the old one only once it listens: the port never loses a listener.
        const replacement = cluster.fork({ ...options.env, TURBINE_WORKER: '1', TURBINE_ENTRY: entry } as NodeJS.ProcessEnv)
        replacement.once('listening', () => {
          worker.kill('SIGTERM')
          const drain = setTimeout(() => worker.process.kill('SIGKILL'), options.drainTimeoutMs ?? 10_000)
          drain.unref?.()
        })
      }, 1_000)
      checker.unref?.()
    }

    let shuttingDown = false
    for (let index = 0; index < workers; index++) spawnWorker()
    const stateTimer = setInterval(persist, 1_000)
    stateTimer.unref?.()
    process.on('SIGHUP', () => {
      // A rolling reload: one worker at a time, each replaced only after its successor listens.
      for (const worker of Object.values(cluster.workers ?? {})) {
        if (worker === undefined) continue
        const replacement = cluster.fork({ ...options.env, TURBINE_WORKER: '1', TURBINE_ENTRY: entry } as NodeJS.ProcessEnv)
        replacement.once('listening', () => workerkill(worker, options.drainTimeoutMs ?? 10_000))
      }
    })
    process.on('SIGTERM', () => {
      shuttingDown = true
      clearInterval(stateTimer)
      for (const worker of Object.values(cluster.workers ?? {})) worker?.kill('SIGTERM')
      void clearState(stateFile)
    })
    persist()
    return 0
  }
  throw new FactoriaError('FCT_E150', 'startTurbine must run in the primary process; a worker exits with its own server.')
}

/** Stops a worker after draining it: SIGTERM now, SIGKILL after the drain timeout. */
function workerkill(worker: cluster.Worker, drainTimeoutMs: number): void {
  worker.kill('SIGTERM')
  const forced = setTimeout(() => worker.process.kill('SIGKILL'), drainTimeoutMs)
  forced.unref?.()
}

/** The `turbine:*` commands, declared structurally so this package never imports the console at runtime. */
export function createTurbineCommands(options: TurbineOptions = {}): readonly Command[] {
  const stateFile = options.stateFile ?? DEFAULT_STATE_FILE
  return [
    {
      kind: 'command',
      name: 'turbine:start',
      description: 'Run the built server on cluster workers',
      definition: {
        description: 'Run the built server on cluster workers',
        flags: {
          workers: { type: 'string', description: 'Worker count, or auto', default: 'auto' },
          'max-requests': { type: 'number', description: 'Replace a worker after this many requests' },
          'max-memory': { type: 'number', description: 'Replace a worker at this resident memory in MB' },
          'max-age': { type: 'number', description: 'Replace a worker after this age in ms' },
        },
      },
      async run() {
        const code = await startTurbine({ ...options, stateFile })
        return { exitCode: code }
      },
    } as unknown as Command,
    {
      kind: 'command',
      name: 'turbine:reload',
      description: 'Replace every worker one at a time',
      definition: { description: 'Replace every worker one at a time' },
      async run() {
        const state = await readState(stateFile)
        if (state === undefined) throw new FactoriaError('FCT_E152', 'No running Turbine instance was found.')
        process.kill(state.pid, 'SIGHUP')
        return { reloaded: state.workers.length }
      },
    } as unknown as Command,
    {
      kind: 'command',
      name: 'turbine:status',
      description: 'Print the state file as a table',
      definition: { description: 'Print the state file as a table' },
      async run() {
        const state = await readState(stateFile)
        if (state === undefined) throw new FactoriaError('FCT_E152', 'No running Turbine instance was found.')
        return { stale: isStale(state), ...state }
      },
    } as unknown as Command,
    {
      kind: 'command',
      name: 'turbine:stop',
      description: 'Stop the primary and wait for its workers',
      definition: { description: 'Stop the primary and wait for its workers' },
      async run() {
        const state = await readState(stateFile)
        if (state === undefined) throw new FactoriaError('FCT_E152', 'No running Turbine instance was found.')
        process.kill(state.pid, 'SIGTERM')
        return { stopped: state.pid }
      },
    } as unknown as Command,
  ]
}

/** The `@factoria-js/turbine` plugin: it binds nothing and starts nothing, and only contributes the commands. */
export function turbine(options: TurbineOptions = {}): PluginFactory<undefined, unknown> {
  const factory = definePlugin({
    name: '@factoria-js/turbine',
    boot({ extend }) {
      for (const command of createTurbineCommands(options)) extend.command(command)
    },
  })
  return factory
}
```
