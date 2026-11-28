/**
 * Public contracts for `@factoria-js/scheduler`.
 */

/** A parsed 5-field cron expression: the allowed values of each field. */
export interface CronExpression {
  readonly source: string
  readonly minutes: ReadonlySet<number>
  readonly hours: ReadonlySet<number>
  /** Days of the month, 1-31. */
  readonly daysOfMonth: ReadonlySet<number>
  /** Months, 1-12. */
  readonly months: ReadonlySet<number>
  /** Days of the week, 0-6 (0 = Sunday; 7 is accepted in the source and folded to 0). */
  readonly daysOfWeek: ReadonlySet<number>
  /** True when the day-of-month field was not `*`. */
  readonly restrictsDayOfMonth: boolean
  /** True when the day-of-week field was not `*`. */
  readonly restrictsDayOfWeek: boolean
}

export type TaskHandler = () => void | Promise<void>

/** Fluent definition of one scheduled task. */
export interface TaskBuilder {
  /** 5-field cron expression, e.g. every five minutes: five fields separated by spaces. */
  cron(expression: string): TaskBuilder
  everyMinute(): TaskBuilder
  hourly(): TaskBuilder
  /** Every day at `HH:MM` in the task's time zone. */
  dailyAt(time: string): TaskBuilder
  /** IANA zone the cron fields are evaluated in. Default `UTC`. */
  timezone(zone: string): TaskBuilder
  /** Skip a run while the previous one is still running (a cache lock, released afterwards). */
  withoutOverlapping(ttlMs?: number): TaskBuilder
  /** Run on only one server per due minute (a cache lock shared through the cache store). */
  onOneServer(): TaskBuilder
  /** GET this URL before the task starts. A failed ping never fails the task. */
  pingBefore(url: string): TaskBuilder
  /** GET this URL after the task succeeded. */
  thenPing(url: string): TaskBuilder
}

/** A task as registered. */
export interface ScheduledTask {
  readonly name: string
  readonly handler: TaskHandler
  readonly expression: CronExpression
  readonly timezone: string
  readonly overlapTtlMs: number | undefined
  readonly onOneServer: boolean
  readonly pingBefore: string | undefined
  readonly thenPing: string | undefined
}

export type TaskRunStatus = 'ran' | 'failed' | 'skipped-overlap' | 'skipped-server'

export interface TaskRunResult {
  readonly name: string
  readonly status: TaskRunStatus
  readonly error?: Error
}

export interface Schedule {
  /** Registers a task. Without a cron/frequency call the task is invalid (`tasks()` throws). */
  call(name: string, handler: TaskHandler): TaskBuilder
  /** Resolved tasks, in registration order. Throws when a task has no frequency. */
  tasks(): readonly ScheduledTask[]
  /** Runs every task due in the minute of `now` once. This is what the one cron entry calls. */
  runDue(now?: Temporal.Instant): Promise<readonly TaskRunResult[]>
  /** Runs one task now, ignoring its frequency. Throws FCT_E102 while a `withoutOverlapping` task is running. */
  runNow(name: string): Promise<TaskRunResult>
  /** First minute strictly after `from` at which the task is due. */
  nextRun(name: string, from?: Temporal.Instant): Temporal.ZonedDateTime
}

/** Minimal lock surface of `@factoria-js/cache`. */
export interface LockProvider {
  lock(name: string, ttlMs: number): { acquire(): Promise<boolean>; release(): Promise<boolean> }
}
