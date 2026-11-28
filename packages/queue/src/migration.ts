import type { Migration, MigrationContext } from '@factoria-js/database/contracts'
import { queueTablesSql } from './database-driver.ts'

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
