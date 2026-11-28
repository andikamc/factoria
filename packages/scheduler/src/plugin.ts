import { definePlugin } from '@factoria-js/core'
import type { AppContext } from '@factoria-js/core'
import type { Schedule } from './contracts.ts'
import { createSchedule } from './schedule.ts'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    schedule: Schedule
  }
}

/** Configuration of `scheduler()`. */
export interface SchedulerConfig {
  /** Declare tasks: `schedule.call('reports', run).dailyAt('02:00')`. Called once, when `'schedule'` is first resolved. */
  readonly define: (schedule: Schedule) => void
}

interface FlagLike {
  readonly type: 'string' | 'boolean' | 'number'
  readonly description: string
}

interface SchedulerCommandContext {
  readonly flags: Readonly<Record<string, unknown>>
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

interface SchedulerCommand {
  readonly kind: 'command'
  readonly name: string
  readonly description: string
  readonly definition: {
    readonly description: string
    readonly flags?: Readonly<Record<string, FlagLike>>
    run(context: SchedulerCommandContext): Promise<number>
  }
}

const schedulerPlugin = definePlugin<SchedulerConfig>({
  name: '@factoria-js/scheduler',
  register({ container, config }) {
    container.singleton('schedule', () => {
      // `cache` is optional: it is only resolved when a task uses onOneServer/withoutOverlapping.
      const schedule = createSchedule({ locks: () => container.make('cache') })
      config.define(schedule)
      return schedule
    })
  },
  boot({ container, extend }) {
    const run: SchedulerCommand = {
      kind: 'command',
      name: 'schedule:run',
      description: 'Run the scheduled tasks that are due',
      definition: {
        description: 'Run the tasks due this minute once and exit. Add this as the single cron entry: * * * * * fct schedule:run',
        async run(context) {
          await context.app()
          const results = await container.make('schedule').runDue()
          context.output.result(results.map((entry) => ({ name: entry.name, status: entry.status, error: entry.error?.message })))
          if (results.length === 0) context.output.line('No scheduled tasks are due.')
          for (const entry of results) {
            if (entry.status === 'ran') context.output.success(`Ran ${entry.name}`)
            else if (entry.status === 'failed') context.output.error(`Failed ${entry.name}: ${entry.error?.message ?? ''}`)
            else context.output.warn(`Skipped ${entry.name} (${entry.status})`)
          }
          return results.some((entry) => entry.status === 'failed') ? 1 : 0
        },
      },
    }
    const list: SchedulerCommand = {
      kind: 'command',
      name: 'schedule:list',
      description: 'List the scheduled tasks',
      definition: {
        description: 'List the scheduled tasks with their cron expression, zone and next run',
        async run(context) {
          await context.app()
          const schedule = container.make('schedule')
          const rows = schedule.tasks().map((task) => ({
            name: task.name,
            cron: task.expression.source,
            timezone: task.timezone,
            next: schedule.nextRun(task.name).toString({ smallestUnit: 'minute' }),
            flags: [task.onOneServer ? 'one-server' : '', task.overlapTtlMs === undefined ? '' : 'no-overlap'].filter((flag) => flag !== '').join(',') || '-',
          }))
          context.output.result(rows)
          if (rows.length === 0) context.output.line('No scheduled tasks.')
          else context.output.table(rows, ['name', 'cron', 'timezone', 'next', 'flags'])
          return 0
        },
      },
    }
    extend.command(run)
    extend.command(list)
  },
})

/** The `@factoria-js/scheduler` plugin: binds `'schedule'` and adds `schedule:run` and `schedule:list`. */
export function scheduler(config: SchedulerConfig) {
  return schedulerPlugin(config)
}
