import type { Database } from '@factoria-js/database/contracts'

/** Who or what an entry is about: a type name (`'invoice'`) and an id. The id is stored as text. */
export interface ActivitySubject {
  /** What kind of thing it is. Letters, digits and `_ . : -`, at most 64 characters. */
  readonly type: string
  /** Its id: a non-empty string or a finite number, at most 191 characters as text. */
  readonly id: string | number
}

/** Who caused an entry. Any object with an `id` fits, including a `@factoria-js/core` actor or an auth user. */
export interface ActivityCauser {
  /** The causer's id: a non-empty string or a finite number. */
  readonly id: string | number
  /** What kind of causer. Defaults to the `causerType` option (`'user'`). */
  readonly type?: string | undefined
}

/** Outcome of an activity entry. */
export type ActivityOutcome = 'success' | 'failure'

/** Stored error summary for a failed activity: name and message only. */
export interface ActivityErrorInfo {
  /** Error constructor or class name (e.g. `'TypeError'`). */
  readonly name: string
  /** Error message (with any secrets masked). */
  readonly message: string
}

/** Minimal HTTP request context accepted by {@link ActivityBuilder.request}. Matches `@factoria-js/core`'s `HttpContext`. */
export interface ActivityRequestContext {
  /** Client IP address (`ctx.clientIp`). */
  readonly clientIp?: string | undefined
  /** Request correlation id (`ctx.requestId`). */
  readonly requestId?: string | undefined
  /** Request headers (`ctx.headers`). */
  readonly headers?: Headers | Readonly<Record<string, string | undefined>> | undefined
  /** Underlying `Request` (`ctx.request`), used as a header fallback if `headers` is omitted. */
  readonly request?: Request | undefined
}

/** One stored entry of the activity log. */
export interface ActivityEntry {
  /** The row id; grows with time, so it is also the pagination cursor. */
  readonly id: number
  /** The log the entry belongs to (`logName` default `'default'`). */
  readonly logName: string
  /** The human-readable sentence, e.g. `Invoice approved`. */
  readonly description: string
  /** A short machine name for the kind of event, e.g. `approved`, or `null`. */
  readonly event: string | null
  /** What the event was about, or `null`. The id is text. */
  readonly subject: { readonly type: string; readonly id: string } | null
  /** Who caused it, or `null`. The id is text. */
  readonly causer: { readonly type: string; readonly id: string } | null
  /** Free-form properties; sensitive keys are stored as `[REDACTED]`. */
  readonly properties: Readonly<Record<string, unknown>>
  /** The batch the entry was written in (see `ActivityLog.batch`), or `null`. */
  readonly batchId: string | null
  /** When the entry was written. */
  readonly createdAt: Temporal.Instant
  /** Outcome (`'success'`, `'failure'`, or `null`). Present when `activityLogOutcomeMigration()` has run. */
  readonly outcome?: ActivityOutcome | null
  /** Error name and message, or `null`. Present when `activityLogOutcomeMigration()` has run. */
  readonly error?: ActivityErrorInfo | null
  /** Client IP captured by `.request()`, or `null`. Present when `activityLogOutcomeMigration()` has run. */
  readonly ip?: string | null
  /** User-Agent header (truncated to 255 characters), or `null`. Present when `activityLogOutcomeMigration()` has run. */
  readonly userAgent?: string | null
  /** Request id captured by `.request()`, or `null`. Present when `activityLogOutcomeMigration()` has run. */
  readonly requestId?: string | null
}

/** The fluent, immutable builder. Every method returns a new builder; `log()` writes the entry. */
export interface ActivityBuilder {
  /** Puts the entry in the log `name` instead of the default log. */
  in(name: string): ActivityBuilder
  /** Sets the subject, the thing the event was about. */
  on(subject: ActivitySubject): ActivityBuilder
  /** Sets the causer. `null` means "nobody", which also switches off the causer taken from the request context. */
  by(causer: ActivityCauser | null): ActivityBuilder
  /** Adds properties; later calls are merged over earlier ones (shallow). */
  with(properties: Readonly<Record<string, unknown>>): ActivityBuilder
  /** Sets the event name, e.g. `approved`. */
  event(name: string): ActivityBuilder
  /**
   * Records whether the action succeeded or failed, with an optional error (stored as `name` and `message` only).
   * Stored when `activityLogOutcomeMigration()` has run; ignored silently otherwise.
   */
  outcome(outcome: ActivityOutcome, error?: unknown): ActivityBuilder
  /**
   * Captures client IP, User-Agent (truncated to 255 characters) and request id from `ctx` when available.
   * Stored when `activityLogOutcomeMigration()` has run; ignored silently otherwise.
   */
  request(ctx: ActivityRequestContext): ActivityBuilder
  /**
   * Writes the entry and resolves with it. Without `by()` the causer is the actor of the current request
   * (`setActor()` in `@factoria-js/core`). Resolves with `undefined`, writing nothing, when the log is disabled.
   * @throws FactoriaError FCT_E042 for an invalid description, name, subject or causer.
   */
  log(description: string): Promise<ActivityEntry | undefined>
}

/** Filter and page options of the query helpers. Results are newest first. */
export interface ActivityQuery {
  /** Filter by log name (scope). */
  readonly logName?: string | undefined
  /** Filter by subject type, or both subject type and id. */
  readonly subject?: ActivitySubject | { readonly type: string; readonly id?: string | number | undefined } | undefined
  /** Filter by causer. */
  readonly causer?: ActivityCauser | undefined
  /** Filter by event name. */
  readonly event?: string | undefined
  /** Filter by batch UUID. */
  readonly batchId?: string | undefined
  /** Filter by outcome (`'success'` or `'failure'`). */
  readonly outcome?: ActivityOutcome | undefined
  /** At most this many entries, 1 to 1000. Defaults to 50. */
  readonly limit?: number | undefined
  /** Cursor: only entries older than this id, i.e. pass the `id` of the last entry of the previous page. */
  readonly before?: number | undefined
}

/** The `activityLog` service: the builder, batches, queries and cleanup. */
export interface ActivityLog extends ActivityBuilder {
  /**
   * Runs `work` with a builder whose entries all share one new `batch_id` (a UUID) and returns its result.
   * Builders derived from it keep the batch id.
   */
  batch<T>(work: (log: ActivityBuilder) => Promise<T>): Promise<T>
  /** Queries entries matching any combination of filters in `query`, newest first. */
  query(query?: ActivityQuery): Promise<readonly ActivityEntry[]>
  /** Entries about `subject`, newest first. */
  forSubject(subject: ActivitySubject, query?: ActivityQuery): Promise<readonly ActivityEntry[]>
  /** Entries caused by `causer`, newest first. */
  causedBy(causer: ActivityCauser, query?: ActivityQuery): Promise<readonly ActivityEntry[]>
  /** Entries of the log `name`, newest first. */
  inLog(name: string, query?: ActivityQuery): Promise<readonly ActivityEntry[]>
  /** Deletes entries older than `olderThanDays` days (a number of 0 or more) and returns how many went. */
  prune(options: { readonly olderThanDays: number }): Promise<number>
}

/** Options of the `activityLog()` plugin and of `createActivityLog()`. */
export interface ActivityLogOptions {
  /** `false` turns writing off: `log()` resolves with `undefined`. Default `true`. */
  readonly enabled?: boolean
  /** The log name used when `in()` is not called. Default `'default'`. */
  readonly logName?: string
  /** The table name. Default `'activity_log'`; pass the same name to `activityLogMigration()`. */
  readonly table?: string
  /** The type given to a causer that has none, including the request actor. Default `'user'`. */
  readonly causerType?: string
  /** Extra dotted property paths to redact, on top of the keys `redact()` of `@factoria-js/core` already hides. */
  readonly redact?: readonly string[]
  /**
   * Chain every new entry to the one before it (`prev_hash`, `hash`), so an edited, deleted or reordered row is found by
   * `verifyActivityChain()`. Needs `activityLogHashChainMigration()`. `{ key }` makes the hash an HMAC-SHA256 with that key,
   * which an attacker with write access to the table cannot recompute. Default off.
   */
  readonly hashChain?: boolean | { readonly key?: string }
}

/** Options of {@link verifyActivityChain}. */
export interface VerifyActivityChainOptions {
  /** The database to read. Pass `() => app.container.make('db')` from a command or a job. */
  readonly database: () => Pick<Database, 'from'>
  /** The table name. Default `'activity_log'`. */
  readonly table?: string
  /** The HMAC key the chain was written with, when `hashChain` was given `{ key }`. */
  readonly key?: string
  /** Check entries from this id on. The entry before it anchors the chain. */
  readonly from?: number
  /** Check entries up to and including this id. */
  readonly to?: number
  /** Rows read per query, 1 to 1000. Default 500. */
  readonly batchSize?: number
}

/** Why an entry failed the chain check: a missing hash after the chain started, a broken link, or a hash that does not match its row. */
export type ActivityChainBreak = 'missing-hash' | 'link' | 'hash'

/** Result of {@link verifyActivityChain}. `firstBad` names the first entry that fails. */
export interface ActivityChainReport {
  /** True when every checked entry verifies. */
  readonly ok: boolean
  /** Entries with a hash that were checked. Rows written before `hashChain` was on are skipped. */
  readonly checked: number
  readonly firstBad?: { readonly id: number; readonly reason: ActivityChainBreak }
}
