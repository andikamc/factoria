/** One migration for every table `@factoria-js/reports` uses: `export default reportsMigration()`. */
import type { Database, Migration, MigrationContext } from '@factoria-js/database'
import { EXPORT_RUNS_TABLE, planExportTable, planIdempotencyColumns, planStageColumns } from './exports.ts'
import { IMPORT_TABLES, planImportTables } from './imports.ts'

/**
 * Adds nullable `idempotency_key` and a unique index on `(user_id, idempotency_key)` to `export_runs`, so
 * `exports.request(…, { idempotencyKey })` persists across finished runs. A separate additive migration:
 * `reportsMigration()` is unchanged.
 */
export function reportsIdempotencyMigration(table: string = EXPORT_RUNS_TABLE): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema }: MigrationContext) => {
      planIdempotencyColumns({ schema } as unknown as Database, table)
    },
    down: ({ schema }: MigrationContext) => {
      schema.dropIndex(table, `${table}_user_idempotency_unique`).dropColumn(table, 'idempotency_key')
    },
  })
}

/**
 * Adds `stage` and `meta` to `export_runs`, for tracked runs that call `ctx.stage()` and `ctx.meta()`. A separate
 * migration: `reportsMigration()` already ran in apps, so its output does not change. Apps without it keep working;
 * `stage()` and `meta()` are then no-ops with one warning.
 */
export function reportsStageMigration(table: string = EXPORT_RUNS_TABLE): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema }: MigrationContext) => {
      planStageColumns({ schema } as unknown as Database, table)
    },
    down: ({ schema }: MigrationContext) => {
      schema.dropColumn(table, 'stage').dropColumn(table, 'meta')
    },
  })
}

export function reportsMigration(): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema }: MigrationContext) => {
      // The planners take a Database for its schema builder only.
      const view = { schema } as unknown as Database
      planExportTable(view, EXPORT_RUNS_TABLE)
      planImportTables(view)
    },
    down: ({ schema }: MigrationContext) => {
      schema.dropTable(IMPORT_TABLES.changes).dropTable(IMPORT_TABLES.rows).dropTable(IMPORT_TABLES.batches).dropTable(EXPORT_RUNS_TABLE)
    },
  })
}
