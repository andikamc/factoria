/**
 * Public API of `@factoria-js/database` (design §8). This entry never imports `pg` or
 * `mysql2`: drivers load on first use of their connection.
 */
export type * from './contracts.ts'
export { createDialect, fromDriverValue, instantFrom, literal, quoteWith, toInteger } from './dialects/base.ts'
export type { DialectSpec } from './dialects/base.ts'
export { mysqlDialect } from './dialects/mysql.ts'
export { postgresDialect } from './dialects/postgres.ts'
export { sqliteColumnType, sqliteDialect } from './dialects/sqlite.ts'
export { databaseFromEnv, mysql, postgres, sqlite } from './drivers/index.ts'
export type { DatabaseEngine, MysqlOptions, PostgresOptions, SqliteOptions } from './drivers/index.ts'
export { createDatabaseManager, defineDatabaseConfig } from './manager.ts'
export type { DatabaseManagerOptions } from './manager.ts'
export { createMigrator, defineMigration, defineSeeder } from './migrations.ts'
export type { MigratorOptions } from './migrations.ts'
export { importLaravelMigration, laravelMigrationName } from './laravel.ts'
export type { LaravelImportResult } from './laravel.ts'
export { database } from './plugin.ts'
export { backupDatabase } from './backup.ts'
export type { BackupDisk, BackupExecFile, BackupOptions, BackupResult } from './backup.ts'
export { runMigrations } from './commands.ts'
export type { RunMigrationsOptions } from './commands.ts'
export { dbErrorDetails } from './error-details.ts'
export type { DbErrorDetails } from './error-details.ts'
export { countSql, hasTrailingLimit, pageClientSql, singleStatement, substituteSqlTokens } from './client-sql.ts'
export type { PageClientSqlOptions, PagedClientSql, SubstituteSqlTokensOptions } from './client-sql.ts'
export { compareRanges, copyRange, deleteCopied, missingKeys } from './copy-range.ts'
export type {
  CompareRangesOptions,
  CompareRangesResult,
  CopyRangeOptions,
  CopyRangeResult,
  DeleteCopiedOptions,
  DeleteCopiedResult,
  MissingKeysOptions,
  RangeStats,
} from './copy-range.ts'
export { jsonRow, jsonValue } from './json.ts'
export { createQueryBuilder } from './query/builder.ts'
export type { Runner } from './query/builder.ts'
export { assertUpsertDialect, compileInsertIfAbsent, compileUpsert, hasOnConflict } from './query/upsert.ts'
export { createSchemaBuilder } from './schema.ts'
export { isTransientConnectError, retryDelays } from './retry.ts'
export type { ConnectRetry, ConnectRetryOptions } from './retry.ts'
export { createOutageGuard, isConnectionError } from './outage.ts'
export type { OutageGuard, OutageGuardOptions, OutageVerdict } from './outage.ts'
export { createConnectionRegistry } from './registry.ts'
export type { ConnectionRegistry, ConnectionRegistryOptions, ConnectionSpec } from './registry.ts'
export { connectionSpecSchema } from './connection-schema.ts'
export { databaseEnv } from './env.ts'
export type { DatabaseEnvRules } from './env.ts'
export { rowOf } from './row.ts'
export type { RowReaders } from './row.ts'
