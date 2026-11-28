/**
 * Connection config factories. Each carries the dialect (pure, cheap) and a loader for the
 * driver, which is imported only when the connection is first used. An app that only uses
 * `sqlite()` never loads `pg` or `mysql2`.
 *
 * SQLite is the default engine (ADR 0011): it needs no server and no client library. MySQL (which
 * also covers MariaDB) and PostgreSQL are first-class alternatives, chosen per connection or at
 * deploy time with `databaseFromEnv()`.
 */
import { FactoriaError } from '@factoria-js/core'
import type { ConnectionConfig } from '../contracts.ts'
import { mysqlDialect } from '../dialects/mysql.ts'
import { postgresDialect } from '../dialects/postgres.ts'
import { sqliteDialect } from '../dialects/sqlite.ts'
import type { MysqlOptions } from './mysql.ts'
import type { PostgresOptions } from './postgres.ts'
import type { SqliteOptions } from './sqlite.ts'

export type { MysqlOptions, PostgresOptions, SqliteOptions }

/** SQLite through the built-in `node:sqlite`; `file` may be `:memory:`. */
export function sqlite(options: SqliteOptions): ConnectionConfig<SqliteOptions> {
  return { dialect: sqliteDialect, options, driver: async () => (await import('./sqlite.ts')).sqliteDriver }
}

/** PostgreSQL through `pg` (install it in the app). */
export function postgres(options: PostgresOptions): ConnectionConfig<PostgresOptions> {
  return { dialect: postgresDialect, options, driver: async () => (await import('./postgres.ts')).postgresDriver }
}

/**
 * MySQL, and MariaDB through the same wire protocol, via `mysql2` (install it in the app). One name
 * for both (ADR 0012); conformance runs on MySQL 8.4 and MariaDB 11.4 so differences are caught.
 */
export function mysql(options: MysqlOptions): ConnectionConfig<MysqlOptions> {
  return { dialect: mysqlDialect, options, driver: async () => (await import('./mysql.ts')).mysqlDriver }
}

/** Engines `databaseFromEnv()` understands, in `DB_CONNECTION`. */
export type DatabaseEngine = 'sqlite' | 'mysql' | 'postgres'
const ENGINES: readonly DatabaseEngine[] = ['sqlite', 'mysql', 'postgres']

/**
 * One connection chosen by the environment, so switching engines is a deploy setting:
 * - `DB_CONNECTION`: `sqlite`, `mysql` (MySQL or MariaDB), `postgres` (also `pgsql`, `postgresql`). When it
 *   is not set, the scheme of `DATABASE_URL` decides (`postgres://` is PostgreSQL), so a URL is never
 *   silently ignored; with neither, the engine is SQLite (the default, ADR 0011).
 * - `DATABASE_URL` (`mysql://…`, `postgres://…`), or `DB_HOST`, `DB_PORT`,
 *   `DB_DATABASE`, `DB_USERNAME`, `DB_PASSWORD`; for SQLite, `DB_DATABASE` is the file (default
 *   `storage/app.db`).
 * Unknown engine names fail with FCT_E070 listing the supported ones.
 */
export function databaseFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { readonly prefix?: string; readonly pool?: { readonly max?: number }; readonly json?: 'text' | 'object' } = {},
): ConnectionConfig {
  // A prefix replaces `DB_` and `DATABASE_` (ARCHIVE_CONNECTION, ARCHIVE_URL, ARCHIVE_HOST, …).
  const name = (key: string): string => (options.prefix === undefined ? key : `${options.prefix}${key.replace(/^(DB_|DATABASE_)/, '')}`)
  // An empty variable counts as unset, so `DB_HOST=''` never becomes an empty host.
  const read = (key: string): string | undefined => {
    const value = env[name(key)]
    return value === undefined || value === '' ? undefined : value
  }
  const url = read('DATABASE_URL')
  const scheme = url === undefined ? undefined : url.slice(0, Math.max(0, url.indexOf('://')))
  const raw = (read('DB_CONNECTION') ?? (scheme === undefined || scheme === '' ? 'sqlite' : scheme)).trim().toLowerCase()
  const engine = (raw === 'pgsql' || raw === 'postgresql' ? 'postgres' : raw) as DatabaseEngine
  if (!ENGINES.includes(engine)) {
    throw new FactoriaError('FCT_E070', `${name('DB_CONNECTION')}="${raw}" is not a built-in engine. Use one of: ${ENGINES.join(', ')} (or register a third-party driver in config/database.ts).`)
  }
  const json = options.json === undefined ? {} : { json: options.json }
  if (engine === 'sqlite') return sqlite({ file: read('DB_DATABASE') ?? 'storage/app.db', ...json })
  const portText = read('DB_PORT')
  const port = portText === undefined ? undefined : Number(portText)
  if (port !== undefined && !Number.isInteger(port)) throw new FactoriaError('FCT_E070', `${name('DB_PORT')}="${portText}" is not a port number.`)
  const poolMaxText = read('DB_POOL_MAX')
  const poolMax = poolMaxText === undefined ? undefined : Number(poolMaxText)
  if (poolMax !== undefined && (!Number.isInteger(poolMax) || poolMax < 1)) {
    throw new FactoriaError('FCT_E070', `${name('DB_POOL_MAX')}="${poolMaxText}" must be an integer ≥ 1.`)
  }
  const max = options.pool?.max ?? poolMax
  const pool = max !== undefined ? { max } : options.pool
  const config = {
    ...(url === undefined ? {} : { url }),
    ...(read('DB_HOST') === undefined ? {} : { host: read('DB_HOST') }),
    ...(port === undefined ? {} : { port }),
    ...(read('DB_DATABASE') === undefined ? {} : { database: read('DB_DATABASE') }),
    ...(read('DB_USERNAME') === undefined ? {} : { user: read('DB_USERNAME') }),
    ...(read('DB_PASSWORD') === undefined ? {} : { password: read('DB_PASSWORD') }),
    ...(pool === undefined ? {} : { pool }),
    ...json,
  }
  return engine === 'postgres' ? postgres(config) : mysql(config)
}
