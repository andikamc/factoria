import cluster from 'node:cluster'
import type { Worker } from 'node:cluster'
import { mkdirSync, renameSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { dirname, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FactoriaError } from '@factoria-js/core'
import { defaultWorkers } from './cpus.ts'
import { createPrimaryStore } from './store.ts'
import type { StoreReply, StoreRequest } from './store.ts'

/** A cluster tick as the primary keeps it: its owner worker, every worker that registered it, and its timer. */
interface ClusterTick {
  readonly everyMs: number
  owner: Worker | undefined
  registrants: Worker[]
  timer: ReturnType<typeof setInterval> | undefined
}

/** A worker asks the primary to run a cluster tick. */
interface TickRegister {
  readonly turbine: 'tick:register'
  readonly name: string
  readonly everyMs: number
}

export interface CrashLoopOptions {
  /** More unexpected exits than this inside `windowMs` stop Turbine with FCT_E169. */
  readonly max?: number
  readonly windowMs?: number
}

export interface TurbineOptions {
  /** Built server entry (an absolute path to a `.js` file). */
  readonly entry: string
  /** Worker count, or `'auto'` for the CPUs the cgroup quota allows. Default `'auto'`. */
  readonly workers?: number | 'auto'
  /** Replace a worker after this many requests (jittered). */
  readonly maxRequests?: number
  /** Replace a worker when its resident memory reaches this many MB (jittered). */
  readonly maxMemoryMb?: number
  /** Replace a worker after this age in ms (jittered). */
  readonly maxAgeMs?: number
  /** Fraction, from 0 up to 1, by which each worker's limits vary. Default 0.1. */
  readonly jitter?: number
  /** How long a stopping worker may drain before SIGKILL. Default 10 000. */
  readonly drainTimeoutMs?: number
  readonly crashLoop?: CrashLoopOptions
  /** Where the state file is written. Default `<cwd>/storage/framework/turbine.json`. */
  readonly stateFile?: string
  /** Install SIGHUP (reload) and SIGTERM/SIGINT (stop) handlers on the primary. Default true. */
  readonly signals?: boolean
  /** Extra environment for every worker. */
  readonly env?: NodeJS.ProcessEnv
  /** The shared store that `turbineStore()` talks to. */
  readonly store?: {
    /** Most entries the shared store keeps. On overflow expired entries go first, then the oldest. Default 10 000. */
    readonly maxEntries?: number
  }
}

/** A worker's lifecycle: `starting` until it listens, `listening` while serving, `stopping` while it drains. */
export type TurbineWorkerState = 'starting' | 'listening' | 'stopping'

/** One worker as written to the state file. */
export interface TurbineWorkerInfo {
  readonly id: number
  readonly pid: number | undefined
  readonly startedAt: string
  readonly requests: number
  readonly rssMb: number
  readonly state: TurbineWorkerState
}

/** The state file document: the primary, its workers and the restart count. */
export interface TurbineState {
  readonly pid: number
  readonly startedAt: string
  readonly entry: string
  readonly workers: readonly TurbineWorkerInfo[]
  readonly restarts: number
  readonly updatedAt: string
}

export interface TurbineHandle {
  /** Rolling reload: replace every worker one at a time, the new one listening before the old one stops. */
  reload(): Promise<void>
  /** Stop every worker, remove the state file and resolve. Safe to call twice. */
  stop(): Promise<void>
  /** The current state, the same document that is written to the state file. */
  state(): TurbineState
  /** Resolves when Turbine stops; rejects with FCT_E169 when the workers crash-loop. */
  readonly done: Promise<void>
}

interface Limits {
  readonly requests: number
  readonly memoryMb: number
  readonly ageMs: number
}

/** One worker position: the worker serving it, plus the stats the worker last reported. */
interface Slot {
  readonly id: number
  worker: Worker | undefined
  startedAt: string
  requests: number
  rssMb: number
  state: TurbineWorkerState
  limits: Limits
  pending: Promise<void> | undefined
}

const BACKOFF_START_MS = 100
const BACKOFF_MAX_MS = 5000
const STATE_INTERVAL_MS = 1000
// How long a stopping worker may take to acknowledge its disconnect before SIGTERM goes out anyway.
const DISCONNECT_WAIT_MS = 1000
const DEFAULT_CRASH_LOOP = { max: 5, windowMs: 60_000 }
// Resolved from the file that runs: `.ts` under src, `.js` under dist. The build never copies a second file.
const PRELOAD_HREF = new URL(`./worker-preload${extname(fileURLToPath(import.meta.url))}`, import.meta.url).href

function invalid(message: string): never {
  throw new FactoriaError('FCT_E168', message)
}

function positive(name: string, value: number | undefined): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isFinite(value) || value <= 0) invalid(`${name} must be a positive number, got ${value}.`)
  return value
}

function resolveOptions(options: TurbineOptions): {
  readonly entry: string
  readonly workers: number
  readonly maxRequests: number | undefined
  readonly maxMemoryMb: number | undefined
  readonly maxAgeMs: number | undefined
  readonly jitter: number
  readonly drainTimeoutMs: number
  readonly crashLoop: { readonly max: number; readonly windowMs: number }
  readonly stateFile: string
  readonly env: NodeJS.ProcessEnv
  readonly maxStoreEntries: number
} {
  if (typeof options.entry !== 'string' || options.entry === '') invalid('entry must be the path of a built server file.')
  const requested = options.workers ?? 'auto'
  let workers: number
  if (requested === 'auto') workers = defaultWorkers()
  else if (Number.isInteger(requested) && requested >= 1) workers = requested
  else invalid(`workers must be a whole number of at least 1, or "auto", got ${String(requested)}.`)
  const jitter = options.jitter ?? 0.1
  if (!Number.isFinite(jitter) || jitter < 0 || jitter >= 1) invalid(`jitter must be at least 0 and below 1, got ${jitter}.`)
  const crashLoop = { ...DEFAULT_CRASH_LOOP, ...options.crashLoop }
  const max = positive('crashLoop.max', crashLoop.max)
  if (max === undefined || !Number.isInteger(max)) invalid('crashLoop.max must be a whole number.')
  const windowMs = positive('crashLoop.windowMs', crashLoop.windowMs)
  if (windowMs === undefined) invalid('crashLoop.windowMs must be set.')
  return {
    entry: options.entry,
    workers,
    maxRequests: positive('maxRequests', options.maxRequests),
    maxMemoryMb: positive('maxMemoryMb', options.maxMemoryMb),
    maxAgeMs: positive('maxAgeMs', options.maxAgeMs),
    jitter,
    drainTimeoutMs: positive('drainTimeoutMs', options.drainTimeoutMs) ?? 10_000,
    crashLoop: { max, windowMs },
    stateFile: options.stateFile ?? resolve(process.cwd(), 'storage/framework/turbine.json'),
    env: options.env ?? {},
    maxStoreEntries: positive('store.maxEntries', options.store?.maxEntries) ?? 10_000,
  }
}

/**
 * Sends to a worker that may be going away. A worker's IPC channel can close between `isConnected()` and the write
 * (it is being stopped or has just crashed); the write then fails with EPIPE, reported through the callback. Without
 * the callback Node raises it as an 'error' event and an unhandled one would take the primary down.
 */
function sendTo(worker: Worker, message: unknown): void {
  if (!worker.isConnected()) return
  worker.send(message as Parameters<Worker['send']>[0], (error: Error | null) => {
    // The worker is gone: its exit handler respawns or forgets it. Nothing else to do here.
    void error
  })
}

/** A limit scaled by a random factor in [1 - jitter, 1 + jitter], so workers do not recycle together. */
function jittered(value: number, jitter: number): number {
  return Math.max(1, Math.round(value * (1 + (Math.random() * 2 - 1) * jitter)))
}

function infoOf(slot: Slot, worker: Worker, state: TurbineWorkerState = slot.state): TurbineWorkerInfo {
  return { id: worker.id, pid: worker.process.pid, startedAt: slot.startedAt, requests: slot.requests, rssMb: slot.rssMb, state }
}

/**
 * Starts the Turbine primary: N workers running `entry` on the shared port, with recycling, rolling reload,
 * crash-loop protection and a state file. Call it in the primary process only. Resolves once every worker listens.
 */
export async function startTurbine(options: TurbineOptions): Promise<TurbineHandle> {
  const config = resolveOptions(options)
  const startedAt = new Date().toISOString()
  const slots: Slot[] = []
  for (let id = 1; id <= config.workers; id++) {
    slots.push({ id, worker: undefined, startedAt: '', requests: 0, rssMb: 0, state: 'starting', limits: { requests: Infinity, memoryMb: Infinity, ageMs: Infinity }, pending: undefined })
  }
  // Every forked worker that has not exited yet, including replacements still starting.
  const live = new Set<Worker>()
  // Workers being replaced: their last stats, shown as 'stopping' in the state file until they exit.
  const draining = new Map<Worker, TurbineWorkerInfo>()
  const unexpectedExits: number[] = []
  let restarts = 0
  let stopping = false
  let stopPromise: Promise<void> | undefined
  let stateTimer: ReturnType<typeof setInterval> | undefined

  let resolveDone!: () => void
  let rejectDone!: (error: unknown) => void
  const done = new Promise<void>((resolveFn, rejectFn) => {
    resolveDone = resolveFn
    rejectDone = rejectFn
  })
  // `done` rejects only on a crash loop; a caller that never awaits it must not see an unhandled rejection.
  done.catch(() => undefined)

  let resolveStarted!: () => void
  const started = new Promise<void>((resolveFn) => {
    resolveStarted = resolveFn
  })
  let hasStarted = false

  // The primary round-robins connections itself on every OS; the default policy is left to the kernel elsewhere.
  cluster.schedulingPolicy = cluster.SCHED_RR
  cluster.setupPrimary({ exec: config.entry, execArgv: [...process.execArgv, '--import', PRELOAD_HREF] })

  const limitsFor = (): Limits => ({
    requests: config.maxRequests === undefined ? Infinity : jittered(config.maxRequests, config.jitter),
    memoryMb: config.maxMemoryMb === undefined ? Infinity : jittered(config.maxMemoryMb, config.jitter),
    ageMs: config.maxAgeMs === undefined ? Infinity : jittered(config.maxAgeMs, config.jitter),
  })

  const snapshot = (): TurbineState => {
    const workers: TurbineWorkerInfo[] = []
    for (const slot of slots) {
      if (slot.worker !== undefined) workers.push(infoOf(slot, slot.worker))
    }
    for (const info of draining.values()) workers.push(info)
    return { pid: process.pid, startedAt, entry: config.entry, workers, restarts, updatedAt: new Date().toISOString() }
  }

  const writeState = (): void => {
    if (stopping) return
    mkdirSync(dirname(config.stateFile), { recursive: true })
    const temp = `${config.stateFile}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify(snapshot(), null, 2)}\n`)
    renameSync(temp, config.stateFile)
  }

  const checkStarted = (): void => {
    if (!hasStarted && slots.every((slot) => slot.state === 'listening')) {
      hasStarted = true
      resolveStarted()
    }
  }

  const overLimit = (slot: Slot): boolean =>
    slot.requests >= slot.limits.requests ||
    slot.rssMb >= slot.limits.memoryMb ||
    Date.now() - Date.parse(slot.startedAt) >= slot.limits.ageMs

  /** Forks one worker. Its listeners are attached before the fork returns, so no event is missed. */
  const launch = (slot: Slot): { worker: Worker; ready: Promise<void> } => {
    const worker = cluster.fork({ ...config.env, TURBINE_WORKER: String(slot.id) })
    live.add(worker)
    const ready = new Promise<void>((resolveFn, rejectFn) => {
      worker.once('listening', () => resolveFn())
      worker.once('exit', () => rejectFn(new Error(`worker ${slot.id} exited before it listened`)))
    })
    ready.catch(() => undefined)
    worker.on('message', (message: unknown) => onMessage(slot, worker, message))
    worker.once('exit', () => {
      live.delete(worker)
      onExit(slot, worker)
    })
    return { worker, ready }
  }

  const onMessage = (slot: Slot, worker: Worker, message: unknown): void => {
    if (typeof message !== 'object' || message === null) return
    const control = message as { turbine?: unknown }
    // The store answers any worker: a replacement may already serve requests while the old one still talks to it.
    if (control.turbine === 'store') {
      answerStore(worker, message as StoreRequest)
      return
    }
    if (control.turbine === 'tick:register') {
      onTickRegister(worker, message as TickRegister)
      return
    }
    if (slot.worker !== worker) return
    const stats = message as { turbine?: unknown; requests?: unknown; rssMb?: unknown }
    if (stats.turbine !== 'stats') return
    if (typeof stats.requests === 'number') slot.requests = stats.requests
    if (typeof stats.rssMb === 'number') slot.rssMb = stats.rssMb
    if (!stopping && slot.state === 'listening' && slot.pending === undefined && overLimit(slot)) {
      void recycle(slot).catch(() => undefined)
    }
  }

  // The shared store: lives here in the primary, so it survives recycling and rolling reload.
  // Values arrive over IPC, which already copied them, so the primary does not clone them a second time.
  const store = createPrimaryStore(config.maxStoreEntries, { clone: false })

  const answerStore = (worker: Worker, request: StoreRequest): void => {
    if (!worker.isConnected()) return
    let reply: StoreReply
    try {
      reply = { turbine: 'store:reply', id: request.id, ok: true, result: store.handle(request) }
    } catch (error) {
      reply = { turbine: 'store:reply', id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    sendTo(worker, reply)
  }

  // Cluster ticks: one owner per name, the first registrant still alive. Only the owner gets `tick:run`.
  const ticks = new Map<string, ClusterTick>()

  const startTickTimer = (name: string, tick: ClusterTick): void => {
    if (tick.timer !== undefined) clearInterval(tick.timer)
    tick.timer = setInterval(() => {
      if (stopping || tick.owner === undefined) return
      sendTo(tick.owner, { turbine: 'tick:run', name })
    }, tick.everyMs)
    tick.timer.unref()
  }

  // Hands the tick to the first registrant still alive, or stops its timer when none is left.
  const handOff = (name: string, tick: ClusterTick): void => {
    tick.owner = tick.registrants.find((candidate) => live.has(candidate) && !candidate.isDead())
    if (tick.owner !== undefined) {
      startTickTimer(name, tick)
      return
    }
    if (tick.timer !== undefined) clearInterval(tick.timer)
    tick.timer = undefined
  }

  const onTickRegister = (worker: Worker, message: TickRegister): void => {
    if (stopping || typeof message.name !== 'string' || typeof message.everyMs !== 'number') return
    let tick = ticks.get(message.name)
    if (tick === undefined) {
      tick = { everyMs: message.everyMs, owner: undefined, registrants: [], timer: undefined }
      ticks.set(message.name, tick)
    }
    if (!tick.registrants.includes(worker)) tick.registrants.push(worker)
    if (tick.owner === undefined) handOff(message.name, tick)
  }

  const dropTicksOf = (worker: Worker): void => {
    for (const [name, tick] of ticks) {
      tick.registrants = tick.registrants.filter((candidate) => candidate !== worker)
      if (tick.owner === worker) handOff(name, tick)
    }
  }

  const onExit = (slot: Slot, worker: Worker): void => {
    dropTicksOf(worker)
    // The replaced worker exits after the swap, and a stopped worker exits during stop: neither is unexpected.
    if (stopping || slot.worker !== worker) return
    slot.worker = undefined
    slot.state = 'starting'
    const now = Date.now()
    unexpectedExits.push(now)
    while (unexpectedExits.length > 0 && now - unexpectedExits[0]! > config.crashLoop.windowMs) unexpectedExits.shift()
    if (unexpectedExits.length > config.crashLoop.max) {
      rejectDone(
        new FactoriaError(
          'FCT_E169',
          `Workers exited unexpectedly ${unexpectedExits.length} times within ${config.crashLoop.windowMs} ms; Turbine stopped every worker.`,
        ),
      )
      void stopAll()
      return
    }
    restarts += 1
    writeState()
    // A replacement in progress takes the slot over when it listens; respawning here would duplicate it.
    if (slot.pending !== undefined) return
    const delay = Math.min(BACKOFF_START_MS * 2 ** (unexpectedExits.length - 1), BACKOFF_MAX_MS)
    setTimeout(() => {
      if (!stopping && slot.worker === undefined && slot.pending === undefined) spawn(slot)
    }, delay)
  }

  /** Forks the worker for an empty slot and marks the slot listening once that worker listens. */
  const spawn = (slot: Slot): void => {
    slot.startedAt = new Date().toISOString()
    slot.requests = 0
    slot.rssMb = 0
    slot.state = 'starting'
    slot.limits = limitsFor()
    const { worker, ready } = launch(slot)
    slot.worker = worker
    writeState()
    ready.then(
      () => {
        if (slot.worker !== worker) return
        slot.state = 'listening'
        writeState()
        checkStarted()
      },
      () => undefined,
    )
  }

  /**
   * Asks the worker to drain and resolves when it replies `drained`, when it exits, or after `drainTimeoutMs`.
   * Draining, the worker stops accepting (the primary hands new connections to the other workers) and answers
   * every connection it had already accepted, including one whose request has not arrived yet.
   */
  const drainWorker = (worker: Worker): Promise<void> =>
    new Promise<void>((resolveFn) => {
      const onDrained = (message: unknown): void => {
        if ((message as { turbine?: unknown } | null)?.turbine === 'drained') finish()
      }
      const finish = (): void => {
        clearTimeout(timer)
        worker.off('message', onDrained)
        worker.off('exit', finish)
        resolveFn()
      }
      const timer = setTimeout(finish, config.drainTimeoutMs)
      worker.on('message', onDrained)
      worker.once('exit', finish)
      sendTo(worker, { turbine: 'drain' })
    })

  /**
   * Drains, disconnects, then SIGTERM, then SIGKILL after the drain timeout. Resolves once the worker is gone.
   * The drain comes first so that no connection the worker already accepted is dropped when it disconnects:
   * the disconnect closes the app's servers and destroys their idle connections.
   */
  const stopWorker = async (worker: Worker): Promise<void> => {
    if (!worker.isDead() && worker.isConnected()) await drainWorker(worker)
    if (!worker.isDead() && worker.isConnected()) {
      await new Promise<void>((resolveFn) => {
        const timer = setTimeout(resolveFn, DISCONNECT_WAIT_MS)
        worker.once('disconnect', () => {
          clearTimeout(timer)
          resolveFn()
        })
        worker.disconnect()
      })
    }
    if (!worker.isDead()) {
      worker.process.kill('SIGTERM')
      await new Promise<void>((resolveFn) => {
        const timer = setTimeout(() => {
          worker.process.kill('SIGKILL')
        }, config.drainTimeoutMs)
        worker.once('exit', () => {
          clearTimeout(timer)
          resolveFn()
        })
      })
    }
    draining.delete(worker)
  }

  /**
   * Replaces the worker in `slot`: the new one must listen before the old one is told to stop, so the
   * port never has fewer listening workers than configured.
   */
  const replaceWorker = async (slot: Slot): Promise<void> => {
    const old = slot.worker
    if (old === undefined) return
    const { worker: next, ready } = launch(slot)
    try {
      await ready
    } catch (error) {
      // The replacement died before listening: the old worker keeps serving, unless it died too.
      if (slot.worker === undefined && !stopping) spawn(slot)
      throw error
    }
    if (stopping) {
      await stopWorker(next)
      return
    }
    draining.set(old, infoOf(slot, old, 'stopping'))
    slot.worker = next
    slot.startedAt = new Date().toISOString()
    slot.requests = 0
    slot.rssMb = 0
    slot.state = 'listening'
    slot.limits = limitsFor()
    writeState()
    await stopWorker(old)
    writeState()
  }

  const recycle = (slot: Slot): Promise<void> => {
    slot.pending ??= replaceWorker(slot).finally(() => {
      slot.pending = undefined
    })
    return slot.pending
  }

  const reload = async (): Promise<void> => {
    for (const slot of slots) {
      if (stopping) return
      if (slot.pending !== undefined) await slot.pending.catch(() => undefined)
      if (slot.worker !== undefined) await recycle(slot)
    }
  }

  const stopAll = (): Promise<void> => {
    stopPromise ??= (async () => {
      stopping = true
      if (stateTimer !== undefined) clearInterval(stateTimer)
      for (const tick of ticks.values()) {
        if (tick.timer !== undefined) clearInterval(tick.timer)
      }
      store.handle({ turbine: 'store', id: 0, op: 'flush' })
      process.off('SIGHUP', onHup)
      process.off('SIGTERM', onStop)
      process.off('SIGINT', onStop)
      await Promise.all([...live].map((worker) => stopWorker(worker)))
      rmSync(config.stateFile, { force: true })
      resolveDone()
    })()
    return stopPromise
  }

  const onHup = (): void => {
    reload().catch((error: unknown) => {
      process.stderr.write(`turbine: reload failed: ${String(error)}\n`)
    })
  }
  const onStop = (): void => {
    void stopAll()
  }

  for (const slot of slots) spawn(slot)
  stateTimer = setInterval(() => {
    writeState()
  }, STATE_INTERVAL_MS)
  stateTimer.unref()

  try {
    await Promise.race([started, done])
  } catch (error) {
    await stopAll()
    throw error
  }

  if (options.signals !== false) {
    process.on('SIGHUP', onHup)
    process.on('SIGTERM', onStop)
    process.on('SIGINT', onStop)
  }

  return { reload, stop: stopAll, state: snapshot, done }
}
