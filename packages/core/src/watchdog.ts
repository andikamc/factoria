import type { StallWatchdogLike } from './contracts.ts'
import { FactoriaError } from './errors.ts'

/**
 * Aborts work that stops making progress. Exports used to sit at "running" for hours when a query
 * or the writer hung; here, if `touch()` is not called for `stallMs`, the signal aborts with
 * `FCT_E138`, which cancels whatever the signal reaches (a database query, an upload, a job).
 */
export class StallWatchdog implements StallWatchdogLike {
  readonly signal: AbortSignal
  readonly #controller = new AbortController()
  readonly #stallMs: number
  readonly #timer: NodeJS.Timeout
  #last = Date.now()
  #stage = 'start'

  constructor(stallMs: number, parent?: AbortSignal) {
    if (!Number.isFinite(stallMs) || stallMs <= 0) throw new RangeError(`stallMs must be a positive finite number, got ${stallMs}`)
    this.#stallMs = stallMs
    this.signal = parent === undefined ? this.#controller.signal : AbortSignal.any([parent, this.#controller.signal])
    this.#timer = setInterval(() => this.#check(), Math.min(stallMs, Math.max(1_000, Math.floor(stallMs / 4))))
    this.#timer.unref()
  }

  /** Records progress (and what is happening, for the failure message). */
  touch(stage?: string): void {
    this.#last = Date.now()
    if (stage !== undefined) this.#stage = stage
  }

  #check(): void {
    const idle = Date.now() - this.#last
    if (idle < this.#stallMs || this.#controller.signal.aborted) return
    this.#controller.abort(
      new FactoriaError('FCT_E138', `Work stalled: no progress for ${Math.round(idle / 1000)} s during "${this.#stage}".`, {
        expose: true,
        meta: { stage: this.#stage, idleMs: idle },
      }),
    )
  }

  [Symbol.dispose](): void {
    clearInterval(this.#timer)
  }
}
