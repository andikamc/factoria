import { LoggerToken, definePlugin } from '@factoria-js/core'
import { createQueueCommands } from './commands.ts'
import type { Job, Queue, QueueDriver } from './contracts.ts'
import { databaseQueueDriver } from './database-driver.ts'
import { createQueue } from './queue.ts'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    queue: Queue
  }
}

/** Configuration of `queue()`. */
export interface QueueConfig {
  /**
   * `'database'` (default): jobs live in the `db` binding's `factoria_jobs` table.
   * `'sync'`: jobs run inline at dispatch (tests). Or pass any {@link QueueDriver}.
   */
  readonly driver?: 'database' | 'sync' | QueueDriver
  /** Jobs workers may run, by name. */
  readonly jobs?: readonly Job<never>[]
  /** Database connection name for the `database` driver (default connection when omitted). */
  readonly connection?: string
  readonly table?: string
  readonly failedTable?: string
  readonly visibilityMs?: number
  /** Opt in to priority, unique and debounce keys and job history on the `database` driver. See `DatabaseDriverOptions.features`. */
  readonly features?: boolean
  /** With `features`: keep completed jobs in the history table. */
  readonly keepCompleted?: boolean
  /** With `features`: keep failed jobs, with their payload, in the history table. */
  readonly keepFailed?: boolean
  /** With `features`: the default age in ms after which `queue.prune()` deletes history rows. */
  readonly pruneMs?: number
  /**
   * Run the worker loop inside this app: it starts when the app is ready and stops on shutdown, after the
   * job in progress. Lets a small app skip a separate `queue:work` process. Ignored by the `'sync'` driver.
   * `queue` names the queues to read (default `'default'`); `pollMs` is the idle poll interval.
   */
  readonly inlineWorker?: boolean | { readonly queue?: string | readonly string[]; readonly pollMs?: number; readonly concurrency?: number }
}

/** The inline worker of each app, so `shutdown` can stop the loop its `ready` started. */
const inlineWorkers = new WeakMap<object, { readonly controller: AbortController; readonly loop: Promise<void> }>()

const queuePlugin = definePlugin<QueueConfig>({
  name: '@factoria-js/queue',
  register({ container, config, logger }) {
    container.singleton('queue', () => {
      const choice = config.driver ?? 'database'
      const driver =
        choice === 'sync' || typeof choice === 'object'
          ? choice
          : databaseQueueDriver({
              database: () => {
                const manager = container.make('db')
                return config.connection === undefined ? manager : manager.connection(config.connection)
              },
              ...(config.table === undefined ? {} : { table: config.table }),
              ...(config.failedTable === undefined ? {} : { failedTable: config.failedTable }),
              ...(config.visibilityMs === undefined ? {} : { visibilityMs: config.visibilityMs }),
              ...(config.features === undefined ? {} : { features: config.features }),
              ...(config.keepCompleted === undefined ? {} : { keepCompleted: config.keepCompleted }),
              ...(config.keepFailed === undefined ? {} : { keepFailed: config.keepFailed }),
              ...(config.pruneMs === undefined ? {} : { pruneMs: config.pruneMs }),
              logger,
            })
      const appLogger = container.has(LoggerToken) ? container.make(LoggerToken) : logger
      return createQueue({ driver, jobs: config.jobs ?? [], container, logger: appLogger })
    })
  },
  boot({ container, extend }) {
    for (const command of createQueueCommands(() => container.make('queue'))) extend.command(command)
  },
  ready({ container, config, logger, app }) {
    if (app.role !== 'web' || config.inlineWorker === undefined || config.inlineWorker === false || config.driver === 'sync') return
    const options = config.inlineWorker === true ? {} : config.inlineWorker
    const controller = new AbortController()
    const queues = options.queue === undefined ? undefined : typeof options.queue === 'string' ? options.queue : options.queue.join(',')
    // The loop runs in the background, so a failure (the database went away) is logged here rather than left unhandled.
    const loop = container.make('queue').work({
      signal: controller.signal,
      ...(queues === undefined ? {} : { queue: queues }),
      ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
      ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
    }).then(
      () => undefined,
      (error: unknown) => {
        logger.error({ err: error }, 'The inline queue worker stopped after an error')
      },
    )
    inlineWorkers.set(container, { controller, loop })
  },
  async shutdown({ container }) {
    const worker = inlineWorkers.get(container)
    if (worker === undefined) return
    inlineWorkers.delete(container)
    worker.controller.abort()
    await worker.loop
  },
})

/** The `@factoria-js/queue` plugin: binds `'queue'` and adds `queue:work`, `queue:failed` and `queue:retry`. */
export function queue(config: QueueConfig = {}) {
  return queuePlugin(config)
}
