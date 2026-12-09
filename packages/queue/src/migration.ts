import type { Migration, MigrationContext } from '@factoria-js/database/contracts'
import { queueFeatureStatements, queueFlowStatements, queueLimitsSql, queueSignalStatements, queueTablesSql } from './database-driver.ts'

/** Options of `queueMigration()`. The names must match the `table` and `failedTable` options of `queue()`. */
export interface QueueMigrationOptions {
  /** Jobs table. Default `factoria_jobs`. */
  readonly table?: string
  /** Failed jobs table. Default `factoria_failed_jobs`. */
  readonly failedTable?: string
}

/**
 * A migration that creates the job and failed-job tables: `export default queueMigration()`.
 * Uses the same DDL as `createQueueTables`, so the tables match what the database driver expects.
 */
export function queueMigration(options: QueueMigrationOptions = {}): Migration {
  const jobs = options.table ?? 'factoria_jobs'
  const failed = options.failedTable ?? 'factoria_failed_jobs'
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema, db }: MigrationContext) => {
      for (const statement of queueTablesSql(db, jobs, failed)) schema.raw(statement)
    },
    down: ({ schema }: MigrationContext) => {
      schema.dropTable(jobs).dropTable(failed)
    },
  })
}

/**
 * A migration for `rateLimit` on jobs: the rate-window table. Run it after `queueFeaturesMigration()`, with
 * `features: true` on the driver. Its `down` drops the table, which only forgets the current windows.
 */
export function queueLimitsMigration(): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema, db }: MigrationContext) => {
      for (const statement of queueLimitsSql(db)) schema.raw(statement)
    },
    down: ({ schema }: MigrationContext) => {
      schema.dropTable('factoria_job_rates')
    },
  })
}

/**
 * A migration for `waitForSignal`: the signals table. Run it after `queueFlowsMigration()`, with `features: true` on the
 * driver. Its `down` drops the table, which forgets any signal sent but not yet consumed.
 */
export function queueSignalsMigration(): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema, db }: MigrationContext) => {
      for (const statement of queueSignalStatements(db)) schema.raw(statement)
    },
    down: ({ schema }: MigrationContext) => {
      schema.dropTable('factoria_job_signals')
    },
  })
}

/**
 * A migration for chains and batches: the `chain` and `batch_id` columns on the jobs table, and the batches table.
 * Run it after `queueFeaturesMigration()`, with `features: true` on the driver. Its `down` drops the batches table
 * only; the added columns stay, so a rollback never loses queued jobs.
 */
export function queueFlowsMigration(options: QueueFeaturesMigrationOptions = {}): Migration {
  const jobs = options.table ?? 'factoria_jobs'
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema, db }: MigrationContext) => {
      // Like the feature migration, the columns are added unconditionally: a migration runs once.
      for (const statement of queueFlowStatements(db, [], jobs)) schema.raw(statement)
    },
    down: ({ schema }: MigrationContext) => {
      schema.dropTable('factoria_job_batches')
    },
  })
}

/** Options of `queueFeaturesMigration()`. The `table` name must match the `table` option of `queue()`. */
export interface QueueFeaturesMigrationOptions {
  /** Jobs table. Default `factoria_jobs`. */
  readonly table?: string
}

/**
 * A migration for the `features` of the database driver: priority, unique and debounce keys, trace headers and the
 * job history table. Run it after `queueMigration()`, and set `features: true` on the driver. Its `down` drops the
 * history table and the added columns are left in place (a rollback must not lose queued jobs).
 */
export function queueFeaturesMigration(options: QueueFeaturesMigrationOptions = {}): Migration {
  const jobs = options.table ?? 'factoria_jobs'
  const history = 'factoria_job_history'
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema, db }: MigrationContext) => {
      // A migration runs once, under the migrator's own bookkeeping, so the statements are emitted unconditionally.
      for (const statement of queueFeatureStatements(db, [], jobs, history)) schema.raw(statement)
    },
    down: ({ schema }: MigrationContext) => {
      schema.dropTable(history)
    },
  })
}
