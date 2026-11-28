import { FactoriaError } from '@factoria-js/core'
import type { LockProvider, Schedule, ScheduledTask, TaskBuilder, TaskHandler, TaskRunResult } from './contracts.ts'
import { cronMatches, nextCronRun, parseCron } from './cron.ts'

export interface ScheduleOptions {
  /** Where `withoutOverlapping` and `onOneServer` locks live; resolved lazily, once per use. */
  readonly locks?: () => LockProvider
  /** Called when a task throws. Default: the error is only reported in the run result. */
  readonly onError?: (task: ScheduledTask, error: Error) => void
  /** Used for pings. Default: global `fetch`. */
  readonly fetch?: (url: string) => Promise<unknown>
}

const DEFAULT_OVERLAP_TTL_MS = 24 * 60 * 60 * 1000
/** An onOneServer claim must outlive the minute it guards, plus clock skew between servers. */
const ONE_SERVER_TTL_MS = 120_000

interface Draft {
  readonly name: string
  readonly handler: TaskHandler
  cron: ReturnType<typeof parseCron> | undefined
  zone: string
  overlapTtlMs: number | undefined
  onOneServer: boolean
  pingBefore: string | undefined
  thenPing: string | undefined
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/** Creates a schedule. Tasks run when `runDue()` is called once a minute (`fct schedule:run`). */
export function createSchedule(options: ScheduleOptions = {}): Schedule {
  const drafts: Draft[] = []

  const ping = async (url: string | undefined): Promise<void> => {
    if (url === undefined) return
    try {
      await (options.fetch ?? ((target: string) => fetch(target, { signal: AbortSignal.timeout(10_000) })))(url)
    } catch {
      // A monitoring ping must never fail or delay the task.
    }
  }

  const locksOf = (task: ScheduledTask): LockProvider => {
    const provider = options.locks?.()
    if (provider === undefined) {
      throw new FactoriaError('FCT_E102', `Task "${task.name}" uses locks, but the schedule has no cache. Add the cache() plugin.`, { meta: { task: task.name }, expose: false })
    }
    return provider
  }

  const resolve = (draft: Draft): ScheduledTask => {
    if (draft.cron === undefined) throw new TypeError(`Scheduled task "${draft.name}" has no frequency: call cron(), everyMinute(), hourly() or dailyAt().`)
    return {
      name: draft.name,
      handler: draft.handler,
      expression: draft.cron,
      timezone: draft.zone,
      overlapTtlMs: draft.overlapTtlMs,
      onOneServer: draft.onOneServer,
      pingBefore: draft.pingBefore,
      thenPing: draft.thenPing,
    }
  }

  const tasks = (): readonly ScheduledTask[] => drafts.map(resolve)

  /** Runs the handler with pings, and reports failure instead of throwing. */
  async function execute(task: ScheduledTask): Promise<TaskRunResult> {
    await ping(task.pingBefore)
    try {
      await task.handler()
    } catch (error) {
      const failure = asError(error)
      options.onError?.(task, failure)
      return { name: task.name, status: 'failed', error: failure }
    }
    await ping(task.thenPing)
    return { name: task.name, status: 'ran' }
  }

  async function guarded(task: ScheduledTask, minuteKey: string | undefined, onOverlap: 'skip' | 'throw'): Promise<TaskRunResult> {
    if (task.onOneServer && minuteKey !== undefined) {
      // Never released: the claim expires on its own, so a second server in the same minute always loses.
      const claim = locksOf(task).lock(`schedule:${task.name}:${minuteKey}`, ONE_SERVER_TTL_MS)
      if (!(await claim.acquire())) return { name: task.name, status: 'skipped-server' }
    }
    if (task.overlapTtlMs === undefined) return execute(task)
    const overlap = locksOf(task).lock(`schedule:overlap:${task.name}`, task.overlapTtlMs)
    if (!(await overlap.acquire())) {
      if (onOverlap === 'throw') {
        throw new FactoriaError('FCT_E102', `Task "${task.name}" is already running.`, { meta: { task: task.name }, expose: false })
      }
      return { name: task.name, status: 'skipped-overlap' }
    }
    try {
      return await execute(task)
    } finally {
      await overlap.release()
    }
  }

  const find = (name: string): ScheduledTask => {
    const task = tasks().find((entry) => entry.name === name)
    if (task === undefined) throw new RangeError(`No scheduled task named "${name}".`)
    return task
  }

  return {
    call(name, handler): TaskBuilder {
      if (drafts.some((entry) => entry.name === name)) throw new RangeError(`A scheduled task named "${name}" already exists.`)
      const draft: Draft = { name, handler, cron: undefined, zone: 'UTC', overlapTtlMs: undefined, onOneServer: false, pingBefore: undefined, thenPing: undefined }
      drafts.push(draft)
      const builder: TaskBuilder = {
        cron(expression) {
          draft.cron = parseCron(expression)
          return builder
        },
        everyMinute: () => builder.cron('* * * * *'),
        hourly: () => builder.cron('0 * * * *'),
        dailyAt(time) {
          const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time)
          if (match === null) throw new SyntaxError(`dailyAt expects "HH:MM", got "${time}".`)
          return builder.cron(`${Number(match[2])} ${Number(match[1])} * * *`)
        },
        timezone(zone) {
          // Throws RangeError for an unknown zone.
          Temporal.Now.zonedDateTimeISO(zone)
          draft.zone = zone
          return builder
        },
        withoutOverlapping(ttlMs = DEFAULT_OVERLAP_TTL_MS) {
          draft.overlapTtlMs = ttlMs
          return builder
        },
        onOneServer() {
          draft.onOneServer = true
          return builder
        },
        pingBefore(url) {
          draft.pingBefore = url
          return builder
        },
        thenPing(url) {
          draft.thenPing = url
          return builder
        },
      }
      return builder
    },

    tasks,

    async runDue(now = Temporal.Now.instant()) {
      const due = tasks().filter((task) => cronMatches(task.expression, now.toZonedDateTimeISO(task.timezone)))
      const minute = now.epochMilliseconds - (now.epochMilliseconds % 60_000)
      return Promise.all(due.map((task) => guarded(task, String(minute), 'skip')))
    },

    runNow: (name) => guarded(find(name), undefined, 'throw'),

    nextRun(name, from = Temporal.Now.instant()) {
      const task = find(name)
      return nextCronRun(task.expression, from, task.timezone)
    },
  }
}
