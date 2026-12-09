/**
 * The `fct` queue commands: `queue:work`, `queue:failed` and `queue:retry`. Declared structurally
 * (same shape as `@factoria-js/console`'s `Command`) so this package never imports the console.
 */
import type { AppContext } from '@factoria-js/core'
import type { Queue } from './contracts.ts'

interface FlagLike {
  readonly type: 'string' | 'boolean' | 'number'
  readonly description: string
  readonly default?: string | boolean | number
}

interface ArgLike {
  readonly description: string
  readonly required?: boolean
}

interface QueueCommandContext {
  readonly flags: Readonly<Record<string, unknown>>
  readonly args: Readonly<Record<string, unknown>>
  readonly output: {
    line(text?: string): void
    table(rows: readonly Readonly<Record<string, unknown>>[], columns?: readonly string[]): void
    success(text: string): void
    warn(text: string): void
    error(text: string): void
    result(data: unknown): void
  }
  app(): Promise<AppContext>
}

export interface QueueCommand {
  readonly kind: 'command'
  readonly name: string
  readonly description: string
  readonly definition: {
    readonly description: string
    readonly args?: Readonly<Record<string, ArgLike>>
    readonly flags?: Readonly<Record<string, FlagLike>>
    run(context: QueueCommandContext): Promise<number>
  }
}

/** The queue commands. `resolve` returns the queue bound in the app's container. */
export function createQueueCommands(resolve: (app: AppContext) => Queue): readonly QueueCommand[] {
  const work: QueueCommand = {
    kind: 'command',
    name: 'queue:work',
    description: 'Process queued jobs',
    definition: {
      description: 'Process queued jobs until stopped (SIGTERM/SIGINT finish the current job first)',
      flags: {
        queue: { type: 'string', description: 'Queue name(s), comma separated', default: 'default' },
        once: { type: 'boolean', description: 'Process one job and exit' },
        'max-jobs': { type: 'number', description: 'Exit after this many jobs' },
        poll: { type: 'number', description: 'Idle poll interval in ms', default: 500 },
        concurrency: { type: 'number', description: 'Jobs this worker runs at once (1 to 256)', default: 1 },
      },
      async run(context) {
        const queue = resolve(await context.app())
        const controller = new AbortController()
        const stop = (): void => controller.abort()
        process.once('SIGTERM', stop)
        process.once('SIGINT', stop)
        try {
          const maxJobs = typeof context.flags['max-jobs'] === 'number' ? context.flags['max-jobs'] : undefined
          const result = await queue.work({
            queue: typeof context.flags.queue === 'string' ? context.flags.queue : 'default',
            once: context.flags.once === true,
            ...(maxJobs === undefined ? {} : { maxJobs }),
            pollMs: typeof context.flags.poll === 'number' ? context.flags.poll : 500,
            concurrency: typeof context.flags.concurrency === 'number' ? context.flags.concurrency : 1,
            signal: controller.signal,
          })
          context.output.result(result)
          context.output.line(`Processed ${result.processed} job(s), ${result.failed} failed.`)
          return 0
        } finally {
          process.off('SIGTERM', stop)
          process.off('SIGINT', stop)
        }
      },
    },
  }

  const failed: QueueCommand = {
    kind: 'command',
    name: 'queue:failed',
    description: 'List failed jobs',
    definition: {
      description: 'List jobs that exhausted their attempts',
      async run(context) {
        const jobs = await resolve(await context.app()).failed()
        context.output.result(jobs)
        if (jobs.length === 0) context.output.line('No failed jobs.')
        else context.output.table(jobs.map((job) => ({ id: job.id, queue: job.queue, job: job.name, 'failed at': job.failedAt, error: job.exception.split('\n')[0] ?? '' })), ['id', 'queue', 'job', 'failed at', 'error'])
        return 0
      },
    },
  }

  const retry: QueueCommand = {
    kind: 'command',
    name: 'queue:retry',
    description: 'Retry failed jobs',
    definition: {
      description: 'Put a failed job (by id) or all failed jobs back on the queue',
      args: { id: { description: 'Failed job id, or "all"', required: true } },
      async run(context) {
        const raw = String(context.args.id ?? '')
        const target = raw === 'all' ? 'all' : Number(raw)
        if (target !== 'all' && !Number.isInteger(target)) {
          context.output.error(`"${raw}" is not a failed job id. Use a number or "all".`)
          return 1
        }
        const count = await resolve(await context.app()).retry(target)
        context.output.result({ retried: count })
        if (count === 0) context.output.warn('No failed job was retried.')
        else context.output.success(`Retried ${count} job(s).`)
        return 0
      },
    },
  }

  const prune: QueueCommand = {
    kind: 'command',
    name: 'queue:prune',
    description: 'Delete old job history',
    definition: {
      description: 'Delete job history finished more than --older-than ms ago (default: the driver\'s pruneMs). Needs features: true',
      flags: { 'older-than': { type: 'number', description: 'Delete history older than this many ms' } },
      async run(context) {
        const queue = resolve(await context.app())
        if (queue.prune === undefined) {
          context.output.error('queue:prune needs the database driver with features: true and keepCompleted or keepFailed. (FCT_E144)')
          return 1
        }
        const olderThan = typeof context.flags['older-than'] === 'number' ? context.flags['older-than'] : undefined
        const removed = await queue.prune(olderThan)
        context.output.result({ removed })
        context.output.success(`Deleted ${removed} history row(s).`)
        return 0
      },
    },
  }

  return [work, failed, retry, prune]
}
