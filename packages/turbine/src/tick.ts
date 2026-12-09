import { FactoriaError } from '@factoria-js/core'

/** Options of {@link tick}. */
export interface TickOptions {
  /** How often the tick runs, in ms. */
  readonly everyMs: number
  /**
   * `'cluster'` (default): exactly one worker in the cluster runs the tick, and the primary moves it to another worker
   * when that one exits. `'worker'`: every worker runs it on its own timer.
   */
  readonly scope?: 'cluster' | 'worker'
}

/** A running tick. */
export interface TickHandle {
  /** Stops the tick in this worker. A cluster tick is also released, so the primary can hand it on. */
  stop(): void
}

/** Ticks the primary asks this worker to run, keyed by name. */
const owned = new Map<string, () => void>()
let listening = false

function listen(): void {
  if (listening) return
  listening = true
  process.on('message', (message: unknown) => {
    if (typeof message !== 'object' || message === null) return
    const run = message as { turbine?: unknown; name?: unknown }
    if (run.turbine !== 'tick:run' || typeof run.name !== 'string') return
    owned.get(run.name)?.()
  })
}

function inTurbine(): boolean {
  // TURBINE_WORKER is set only by the supervisor's fork: an IPC channel alone (PM2, child_process.fork) is not Turbine.
  return process.env.TURBINE_WORKER !== undefined && typeof process.send === 'function' && process.connected
}

/**
 * Runs `fn` every `everyMs`. A `scope: 'cluster'` tick (default) runs on exactly one worker of the cluster; outside
 * Turbine it runs in the current process. A run is skipped while the previous one is still running, and an error is
 * logged to stderr without stopping the worker.
 * @throws FactoriaError FCT_E168 when `everyMs` is not a positive number.
 */
export function tick(name: string, fn: () => unknown | Promise<unknown>, options: TickOptions): TickHandle {
  if (!Number.isFinite(options.everyMs) || options.everyMs <= 0) {
    throw new FactoriaError('FCT_E168', `tick "${name}": everyMs must be a positive number, got ${options.everyMs}.`)
  }
  let running = false
  const run = (): void => {
    if (running) return
    running = true
    Promise.resolve()
      .then(fn)
      .catch((error: unknown) => {
        process.stderr.write(`turbine: tick "${name}" failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
      })
      .finally(() => {
        running = false
      })
  }

  if (options.scope === 'worker' || !inTurbine()) {
    const timer = setInterval(run, options.everyMs)
    timer.unref()
    return { stop: () => clearInterval(timer) }
  }

  listen()
  owned.set(name, run)
  // A closed channel (the primary is disconnecting this worker) fails through the callback, not as an 'error' event.
  process.send!({ turbine: 'tick:register', name, everyMs: options.everyMs }, (error: Error | null) => {
    void error
  })
  return {
    stop() {
      if (owned.get(name) === run) owned.delete(name)
    },
  }
}
