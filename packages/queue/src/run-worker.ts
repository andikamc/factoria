import type { Application } from '@factoria-js/core'

/** Options of `runWorker(app, options)`. */
export interface RunWorkerOptions {
  /** Queue name(s), comma separated. Default `'default'`. */
  readonly queue?: string
  /** Idle poll interval in ms. Default 500. */
  readonly pollMs?: number
  /** Aborting stops the worker after the job in progress, like SIGTERM or SIGINT. */
  readonly signal?: AbortSignal
  /** Called with a crash that escapes the worker loop. Errors it throws are ignored. */
  readonly onError?: (error: unknown) => void | Promise<void>
}

/**
 * Runs the queue worker inside `app` until SIGTERM, SIGINT or `options.signal` stops it, then shuts the app down.
 * Dedicated worker processes should create the app with `role: 'worker'` so `'web'`-only background loops
 * (such as `inlineWorker`) stay disabled, while keeping compatibility with apps created with any role.
 * Resolves to an exit code: 0 when the worker stopped cleanly, 1 when the loop crashed or shutdown threw. It never
 * calls `process.exit`, so the caller decides how the process ends.
 */
export async function runWorker(app: Application, options: RunWorkerOptions = {}): Promise<number> {
  const controller = new AbortController()
  const stop = (): void => controller.abort()
  const external = options.signal
  if (external?.aborted === true) controller.abort()
  external?.addEventListener('abort', stop, { once: true })
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  let code = 0
  try {
    await app.container.make('queue').work({
      ...(options.queue === undefined ? {} : { queue: options.queue }),
      ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
      signal: controller.signal,
    })
  } catch (error) {
    code = 1
    try {
      await options.onError?.(error)
    } catch {
      // A failing error hook must not change the exit code or hide the worker's own failure.
    }
  } finally {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
    external?.removeEventListener('abort', stop)
    try {
      await app.shutdown('worker stopped')
    } catch {
      code = 1
    }
  }
  return code
}
