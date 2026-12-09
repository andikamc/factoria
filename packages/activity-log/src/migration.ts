import type { Migration, SchemaBuilder } from '@factoria-js/database/contracts'

/** The default table name of the activity log. */
export const DEFAULT_ACTIVITY_TABLE = 'activity_log'

function define(schema: SchemaBuilder, table: string): void {
  schema
    .createTable(table, (t) => {
      t.bigIncrements('id')
      t.string('log_name', 191)
      t.text('description')
      t.string('event', 64).nullable()
      t.string('subject_type', 64).nullable()
      t.string('subject_id', 191).nullable()
      t.string('causer_type', 64).nullable()
      t.string('causer_id', 191).nullable()
      t.text('properties')
      t.string('batch_id', 36).nullable()
      t.timestamptz('created_at')
    })
    .createIndex(table, ['subject_type', 'subject_id'], { name: `${table}_subject` })
    .createIndex(table, ['causer_type', 'causer_id'], { name: `${table}_causer` })
    .createIndex(table, ['log_name'], { name: `${table}_log_name` })
}

/** A migration that creates the activity-log table: `export default activityLogMigration()`. */
export function activityLogMigration(table: string = DEFAULT_ACTIVITY_TABLE): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema }: { readonly schema: SchemaBuilder }) => {
      define(schema, table)
    },
    down: ({ schema }: { readonly schema: SchemaBuilder }) => {
      schema.dropTable(table)
    },
  })
}

/**
 * Additive migration for the tamper-evident chain: adds the `prev_hash` and `hash` columns. Run it before turning on
 * `hashChain`. Rows written before it stay unhashed, and `verifyActivityChain()` skips them.
 */
export function activityLogHashChainMigration(table: string = DEFAULT_ACTIVITY_TABLE): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema }: { readonly schema: SchemaBuilder }) => {
      schema.addColumn(table, (t) => {
        t.string('prev_hash', 64).nullable()
        t.string('hash', 64).nullable()
      })
    },
    down: ({ schema }: { readonly schema: SchemaBuilder }) => {
      schema.dropColumn(table, 'hash').dropColumn(table, 'prev_hash')
    },
  })
}

/**
 * Additive migration adding outcome (`outcome`, `error_name`, `error_message`) and request metadata
 * (`ip`, `user_agent`, `request_id`) columns to the activity-log table.
 * The original `activityLogMigration()` stays unchanged, and writes without this migration keep working.
 */
export function activityLogOutcomeMigration(table: string = DEFAULT_ACTIVITY_TABLE): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    transaction: false as const,
    up: ({ schema }: { readonly schema: SchemaBuilder }) => {
      schema
        .addColumn(table, (t) => {
          t.string('outcome', 16).nullable()
          t.string('error_name', 191).nullable()
          t.text('error_message').nullable()
          t.string('ip', 64).nullable()
          t.string('user_agent', 255).nullable()
          t.string('request_id', 191).nullable()
        })
        .createIndex(table, ['outcome'], { concurrently: true, name: `${table}_outcome` })
    },
    down: ({ schema }: { readonly schema: SchemaBuilder }) => {
      schema
        .dropIndex(table, `${table}_outcome`)
        .dropColumn(table, 'request_id')
        .dropColumn(table, 'user_agent')
        .dropColumn(table, 'ip')
        .dropColumn(table, 'error_message')
        .dropColumn(table, 'error_name')
        .dropColumn(table, 'outcome')
    },
  })
}
