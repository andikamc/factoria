/**
 * Database dumps for `fct db:backup` and `backupDatabase()`. No shell ever runs: `pg_dump`, `mysqldump` (or
 * `mariadb-dump`) and SQLite's `VACUUM INTO` are started with `execFile`, and passwords travel in the environment
 * (`PGPASSWORD`, `MYSQL_PWD`) so they never show up in argv or in `ps`.
 */
import { existsSync, createReadStream, createWriteStream } from '@factoria-js/support/fs'
import { execFile as execFileCallback } from 'node:child_process'
import { mkdir, readdir, rm } from '@factoria-js/support/fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { createGzip } from 'node:zlib'
import { FactoriaError } from '@factoria-js/core'
import type { ConnectionConfig } from './contracts.ts'
import type { MysqlOptions } from './drivers/mysql.ts'
import type { PostgresOptions } from './drivers/postgres.ts'
import type { SqliteOptions } from './drivers/sqlite.ts'
import { notSupported } from './dialects/base.ts'

/** Starts a program without a shell. Rejects when it cannot start or exits non-zero. */
export type BackupExecFile = (file: string, args: readonly string[], options: { readonly env: NodeJS.ProcessEnv }) => Promise<unknown>

/** Where a finished dump is uploaded: any object with `putFile(key, path)`, such as a `@factoria-js/storage` disk. */
export interface BackupDisk {
  putFile(key: string, path: string): Promise<unknown>
}

export interface BackupOptions {
  /** Connection name; it prefixes the file name, so letters, digits, `_` and `-` only. */
  readonly name: string
  /** The connection's config, as `connectionConfigOf()` returns it. */
  readonly config: ConnectionConfig
  /** Directory for the dump; created when missing. */
  readonly output: string
  /** Compress the dump to `.sql.gz`. Default false. */
  readonly gzip?: boolean
  /** Keep the newest N dumps of this connection in `output` and delete the older ones. Unset keeps every dump. */
  readonly keep?: number
  /** Uploads the finished dump to this disk, under `keyPrefix` plus the file name. */
  readonly disk?: BackupDisk
  readonly keyPrefix?: string
  /** MySQL/MariaDB dump program. Default `mysqldump`; use `mariadb-dump` on MariaDB clients. */
  readonly binary?: string
  /** The clock for the file name (UTC). Default `new Date()`. */
  readonly now?: () => Date
  /** Runs the dump program. Defaults to `child_process.execFile`; tests pass a fake. */
  readonly execFile?: BackupExecFile
}

export interface BackupResult {
  /** The dump on disk: `output/<name>-<timestamp>.sql`, or `.sql.gz` with `gzip`. */
  readonly file: string
  /** The disk key the dump was uploaded under, when a `disk` was given. */
  readonly key?: string
  /** Older dumps of this connection that `keep` deleted. */
  readonly pruned: readonly string[]
}

const NAME = /^[A-Za-z0-9_-]+$/
const defaultExecFile: BackupExecFile = async (file, args, options) => {
  await promisify(execFileCallback)(file, [...args], { env: options.env, maxBuffer: 1024 * 1024 })
}

function failure(message: string, cause?: unknown): FactoriaError {
  return new FactoriaError('FCT_E162', `Database backup failed: ${message}.`, { cause })
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

/** UTC stamp for file names: `20261130-085301123`, sortable by name. */
function stampOf(date: Date): string {
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}${pad(date.getUTCMilliseconds(), 3)}`
}

interface Target {
  readonly host?: string
  readonly port?: string
  readonly user?: string
  readonly password?: string
  readonly database?: string
}

/** An empty URL component is absent, and a percent-encoded one is decoded. */
function urlPart(value: string): string | undefined {
  return value === '' ? undefined : decodeURIComponent(value)
}

/** Host, port, user, password and database, from `url` (when given) or the separate options. */
function targetOf(options: { readonly url?: string; readonly host?: string; readonly port?: number; readonly user?: string; readonly password?: string; readonly database?: string }): Target {
  if (options.url === undefined) {
    return { host: options.host, port: options.port === undefined ? undefined : String(options.port), user: options.user, password: options.password, database: options.database }
  }
  const url = new URL(options.url)
  return { host: urlPart(url.hostname), port: urlPart(url.port), user: urlPart(url.username), password: urlPart(url.password), database: urlPart(url.pathname.slice(1)) }
}

function databaseOf(target: Target): string {
  // A name that starts with "-" would be read as an option by mysqldump, so it is refused.
  if (target.database === undefined || target.database.startsWith('-')) throw failure('the connection has no valid database name')
  return target.database
}

function passwordEnv(variable: string, password: string | undefined): NodeJS.ProcessEnv {
  return { ...process.env, ...(password === undefined ? {} : { [variable]: password }) }
}

async function run(exec: BackupExecFile, binary: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  try {
    await exec(binary, args, { env })
  } catch (error) {
    const missing = (error as { readonly code?: unknown } | null)?.code === 'ENOENT'
    throw failure(missing ? `${binary} is not installed or not on PATH` : `${binary} exited with an error`, error)
  }
}

async function dumpPostgres(options: PostgresOptions, file: string, exec: BackupExecFile): Promise<void> {
  const target = targetOf(options)
  const args = ['--format=plain', '--no-password', `--file=${file}`]
  if (target.host !== undefined) args.push(`--host=${target.host}`)
  if (target.port !== undefined) args.push(`--port=${target.port}`)
  if (target.user !== undefined) args.push(`--username=${target.user}`)
  args.push(`--dbname=${databaseOf(target)}`)
  await run(exec, 'pg_dump', args, passwordEnv('PGPASSWORD', target.password))
}

async function dumpMysql(options: MysqlOptions, binary: string, file: string, exec: BackupExecFile): Promise<void> {
  const target = targetOf(options)
  const args = ['--single-transaction', `--result-file=${file}`]
  if (target.host !== undefined) args.push(`--host=${target.host}`)
  if (target.port !== undefined) args.push(`--port=${target.port}`)
  if (target.user !== undefined) args.push(`--user=${target.user}`)
  args.push(databaseOf(target))
  await run(exec, binary, args, passwordEnv('MYSQL_PWD', target.password))
}

/** SQLite's online backup: `VACUUM INTO` writes a consistent copy while the database stays in use. */
async function dumpSqlite(options: SqliteOptions, file: string): Promise<void> {
  if (options.file === ':memory:') throw failure('an in-memory SQLite database has no file to copy')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(options.file, { readOnly: true })
  try {
    db.exec(`vacuum into '${file.replaceAll("'", "''")}'`)
  } finally {
    db.close()
  }
}

async function gzipAndRemove(path: string): Promise<string> {
  const target = `${path}.gz`
  await pipeline(createReadStream(path), createGzip(), createWriteStream(target, { flags: 'wx' }))
  await rm(path)
  return target
}

/** Deletes every dump of `name` in `directory` except the newest `keep`. Only files that match the dump name pattern count. */
async function prune(directory: string, name: string, keep: number): Promise<string[]> {
  const pattern = new RegExp(`^${name}-\\d{8}-\\d{9}\\.sql(\\.gz)?$`)
  const dumps = (await readdir(directory)).filter((file) => pattern.test(file)).toSorted().toReversed()
  const stale = dumps.slice(keep).map((file) => join(directory, file))
  for (const path of stale) await rm(path)
  return stale
}

/**
 * Dumps one connection to `output/<name>-<timestamp>.sql` (`.sql.gz` with `gzip`), optionally uploads it to `disk`,
 * and prunes older dumps when `keep` is set. A missing program, a non-zero exit or a failed copy throws FCT_E162 and
 * removes the partial file. PostgreSQL, MySQL/MariaDB and SQLite are supported; SQLite's dump is a SQLite file (copied
 * with `VACUUM INTO`), not SQL text, despite the `.sql` name.
 */
export async function backupDatabase(options: BackupOptions): Promise<BackupResult> {
  if (!NAME.test(options.name)) throw new FactoriaError('FCT_E075', `Backup name "${options.name}" must use letters, digits, "_" or "-".`)
  if (options.keep !== undefined && (!Number.isSafeInteger(options.keep) || options.keep < 1)) throw new FactoriaError('FCT_E075', 'keep must be a whole number of 1 or more.')
  const engine = options.config.dialect.name
  if (engine !== 'postgres' && engine !== 'mysql' && engine !== 'sqlite') throw notSupported(engine, 'db:backup')
  const exec = options.execFile ?? defaultExecFile
  const stamp = stampOf((options.now ?? (() => new Date()))())
  const plain = join(options.output, `${options.name}-${stamp}.sql`)
  if (existsSync(plain) || existsSync(`${plain}.gz`)) throw failure(`${plain} already exists`)

  let written: string
  try {
    await mkdir(options.output, { recursive: true })
    if (engine === 'postgres') await dumpPostgres(options.config.options as PostgresOptions, plain, exec)
    else if (engine === 'mysql') await dumpMysql(options.config.options as MysqlOptions, options.binary ?? 'mysqldump', plain, exec)
    else await dumpSqlite(options.config.options as SqliteOptions, plain)
    written = options.gzip === true ? await gzipAndRemove(plain) : plain
  } catch (error) {
    await rm(plain, { force: true })
    await rm(`${plain}.gz`, { force: true })
    throw error instanceof FactoriaError ? error : failure('the dump did not finish', error)
  }

  let key: string | undefined
  if (options.disk !== undefined) {
    key = `${options.keyPrefix ?? ''}${written.slice(options.output.length + 1)}`
    try {
      await options.disk.putFile(key, written)
    } catch (error) {
      throw failure('the dump was written but its upload failed', error)
    }
  }
  const pruned = options.keep === undefined ? [] : await prune(options.output, options.name, options.keep)
  return { file: written, ...(key === undefined ? {} : { key }), pruned }
}
