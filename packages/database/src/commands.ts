/**
 * The `fct` database commands of: `migrate`, `migrate:rollback`, `migrate:status`,
 * `db:seed` and `db:wipe`. They are declared structurally (same shape as `@factoria-js/console`'s
 * `Command`) so this package never imports the console at runtime; the console kernel picks them
 * up from `app.extensions.get('command')`.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from '@factoria-js/support/fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import type { AppContext, Lazy } from '@factoria-js/core'
import type { Database, DatabaseManager, DatabasePluginOptions, Migration, MigrationRunResult, Seeder } from './contracts.ts'
import { backupDatabase } from './backup.ts'
import { importLaravelMigration, laravelMigrationName } from './laravel.ts'
import { createMigrator } from './migrations.ts'
import { connectionConfigOf } from './manager.ts'
import { pluginOptionsOf } from './plugin.ts'

interface FlagLike {
  readonly type: 'string' | 'boolean' | 'number'
  readonly description: string
  readonly default?: string | boolean | number
}

/** The slice of the console `CommandContext` these commands use. */
interface DatabaseCommandContext {
  readonly flags: Readonly<Record<string, unknown>>
  readonly output: {
    line(text?: string): void
    table(rows: readonly Readonly<Record<string, unknown>>[], columns?: readonly string[]): void
    success(text: string): void
    warn(text: string): void
    error(text: string): void
    result(data: unknown): void
  }
  app(): Promise<AppContext>
  confirm(question: string): Promise<boolean>
}

/** Structurally the console `Command`. */
export interface DatabaseCommand {
  readonly kind: 'command'
  readonly name: string
  readonly description: string
  readonly definition: {
    readonly description: string
    readonly flags: Readonly<Record<string, FlagLike>>
    run(context: DatabaseCommandContext): Promise<number>
  }
}

const DEFAULT_MIGRATIONS = 'database/migrations'
/** Where a build (`tsc`) puts the compiled migrations, relative to `app.rootDir`. */
const COMPILED_MIGRATIONS = 'dist/database/migrations'
const DEFAULT_SEEDERS = 'database/seeders'

const force: FlagLike = { type: 'boolean', description: 'Run in production without the safety stop' }
const dryRun: FlagLike = { type: 'boolean', description: 'Print the SQL per migration and change nothing' }
const connection: FlagLike = { type: 'string', description: 'Connection name (default: the default connection)' }

/** Stops a writing command in production unless `--force` is given. Returns an exit code when it stops. */
function productionStop(context: DatabaseCommandContext, app: AppContext, command: string): number | undefined {
  if (app.env !== 'production' || context.flags.force === true) return undefined
  return fail(context, `Refusing to run "${command}" in production without --force.`)
}

function fail(context: DatabaseCommandContext, message: string, code?: string): number {
  context.output.error(message)
  context.output.result({ error: { ...(code === undefined ? {} : { code }), message } })
  return 1
}

/** Runs a command body; FactoriaErrors (FCT_E070..E076) print their message and exit 1. */
function guarded(run: (context: DatabaseCommandContext) => Promise<number | undefined>): DatabaseCommand['definition']['run'] {
  return async (context) => {
    try {
      return (await run(context)) ?? 0
    } catch (error) {
      if (isFactoriaError(error)) return fail(context, error.message, error.code)
      throw error
    }
  }
}

function connectionByName(app: AppContext, name: unknown): Database {
  const manager = app.container.make('db')
  // Migrations run on writers only: there are no replicas yet, so a connection name is always a writer.
  return typeof name === 'string' && name !== '' ? manager.connection(name) : manager
}

function connectionOf(app: AppContext, context: DatabaseCommandContext): Database {
  return connectionByName(app, context.flags.connection)
}

function directoryOf(app: AppContext, configured: string | undefined, fallback: string): string {
  return resolve(app.rootDir, configured ?? fallback)
}

function printSql(context: DatabaseCommandContext, result: MigrationRunResult): void {
  for (const entry of result.sql) {
    context.output.line(`-- ${entry.migration}`)
    for (const statement of entry.statements) context.output.line(`${statement};`)
  }
}

function sourceFiles(directory: string): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .toSorted()
    .filter((file) => (file.endsWith('.ts') || file.endsWith('.js')) && !file.endsWith('.d.ts'))
}

function baseName(file: string): string {
  return file.slice(0, file.lastIndexOf('.'))
}

function migratorOf(db: Database, directory: string) {
  const migrations: Record<string, Lazy<Migration>> = {}
  for (const file of sourceFiles(directory)) {
    migrations[baseName(file)] = () => import(pathToFileURL(join(directory, file)).href) as Promise<{ default: Migration }>
  }
  return createMigrator({ database: db, migrations })
}

async function runConfiguredMigrations(
  app: AppContext,
  options: { readonly connection?: unknown; readonly migrations?: string; readonly dryRun?: boolean },
): Promise<MigrationRunResult> {
  const migrator = migratorOf(connectionByName(app, options.connection), directoryOf(app, options.migrations, DEFAULT_MIGRATIONS))
  return migrator.migrate({ dryRun: options.dryRun === true })
}

/** Options for `runMigrations()`. */
export interface RunMigrationsOptions {
  /** Connection name to migrate (default: the manager's default connection). */
  readonly connection?: string
  /** Migrations directory relative to `app.rootDir` (default: the `database()` plugin's `migrations`, or `database/migrations`). */
  readonly migrations?: string
  /** Plan pending migrations without executing them; resolves to `0`. */
  readonly dryRun?: boolean
}

/**
 * The compiled migrations folder, when nothing is configured and the source folder holds no migration files
 * (a built image ships `dist/` only). Undefined in every other case, so the source folder wins when it has files.
 */
function compiledMigrationsFallback(app: AppContext): string | undefined {
  if (sourceFiles(resolve(app.rootDir, DEFAULT_MIGRATIONS)).length > 0) return undefined
  return sourceFiles(resolve(app.rootDir, COMPILED_MIGRATIONS)).length > 0 ? COMPILED_MIGRATIONS : undefined
}

/**
 * Runs the app's configured pending migrations through the migrator and resolves to the number applied.
 * Intended for release-job entry points: never checks `--force` and never calls `process.exit`.
 * Migrations come from `options.migrations`, else the plugin's `migrations`, else `database/migrations`; only when
 * neither is configured and that folder has no migration files is `dist/database/migrations` used instead.
 */
export async function runMigrations(app: AppContext, options: RunMigrationsOptions = {}): Promise<number> {
  const configured = pluginOptionsOf(app.container)
  const result = await runConfiguredMigrations(app, {
    connection: options.connection,
    migrations: options.migrations ?? configured?.migrations ?? compiledMigrationsFallback(app),
    dryRun: options.dryRun,
  })
  return result.ran.length
}

async function loadSeeder(directory: string, file: string): Promise<Seeder> {
  const module = (await import(pathToFileURL(join(directory, file)).href)) as { default?: unknown }
  const seeder = module.default
  if ((seeder as { kind?: unknown } | null)?.kind !== 'seeder') {
    throw new FactoriaError('FCT_E075', `Seeder "${baseName(file)}" must default-export defineSeeder().`)
  }
  return seeder as Seeder
}

/** Catalog query that lists the base tables of the current schema, per dialect. */
function listTablesSql(dialect: string): string {
  switch (dialect) {
    case 'sqlite':
      return "select name from sqlite_master where type = 'table' and name not like 'sqlite\\_%' escape '\\'"
    case 'postgres':
      return "select table_name as name from information_schema.tables where table_schema = current_schema() and table_type = 'BASE TABLE'"
    case 'mysql':
      return "select table_name as name from information_schema.tables where table_schema = database() and table_type = 'BASE TABLE'"
    default:
      throw new FactoriaError('FCT_E075', `db:wipe does not support the "${dialect}" dialect.`)
  }
}

async function wipe(db: Database): Promise<string[]> {
  const { dialect } = db
  const rows = (await db.rawQuery(listTablesSql(dialect.name))).rows
  const tables = rows.map((row) => String(row.name)).toSorted()
  const drop = (table: string): string => `drop table if exists ${dialect.quoteIdentifier(table)}${dialect.name === 'postgres' ? ' cascade' : ''}`

  if (dialect.name === 'mysql') {
    // SET FOREIGN_KEY_CHECKS is per session: a transaction pins one pooled connection for all statements.
    await db.transaction(async (trx) => {
      await trx.query('SET FOREIGN_KEY_CHECKS = 0')
      try {
        for (const table of tables) await trx.query(drop(table))
      } finally {
        await trx.query('SET FOREIGN_KEY_CHECKS = 1')
      }
    })
  } else if (dialect.name === 'sqlite') {
    // The pragma is a no-op inside a transaction, so it runs on the (single) connection directly.
    await db.rawQuery('PRAGMA foreign_keys = OFF')
    try {
      for (const table of tables) await db.rawQuery(drop(table))
    } finally {
      await db.rawQuery('PRAGMA foreign_keys = ON')
    }
  } else {
    for (const table of tables) await db.rawQuery(drop(table))
  }
  return tables
}

/** The five commands, with the migration and seeder directories of the plugin options. */
export function createDatabaseCommands(options: DatabasePluginOptions = {}): readonly DatabaseCommand[] {
  const migrate: DatabaseCommand = {
    kind: 'command',
    name: 'migrate',
    description: 'Run pending database migrations',
    definition: {
      description: 'Run pending database migrations as one batch',
      flags: { 'dry-run': dryRun, force, connection },
      run: guarded(async (context) => {
        const app = await context.app()
        const preview = context.flags['dry-run'] === true
        if (!preview) {
          const stop = productionStop(context, app, 'migrate')
          if (stop !== undefined) return stop
        }
        const result = await runConfiguredMigrations(app, {
          connection: context.flags.connection,
          migrations: options.migrations,
          dryRun: preview,
        })
        context.output.result({ ran: result.ran, sql: result.sql })
        if (preview) {
          if (result.sql.length === 0) context.output.line('Nothing to migrate.')
          else printSql(context, result)
        } else if (result.ran.length === 0) {
          context.output.line('Nothing to migrate.')
        } else {
          for (const name of result.ran) context.output.success(`Migrated ${name}`)
        }
        return 0
      }),
    },
  }

  const rollback: DatabaseCommand = {
    kind: 'command',
    name: 'migrate:rollback',
    description: 'Revert the last migration batch',
    definition: {
      description: 'Revert the last migration batch (or --steps batches)',
      flags: { steps: { type: 'number', description: 'Number of batches to revert', default: 1 }, 'dry-run': dryRun, force, connection },
      run: guarded(async (context) => {
        const app = await context.app()
        const preview = context.flags['dry-run'] === true
        const steps = typeof context.flags.steps === 'number' ? context.flags.steps : 1
        if (!Number.isInteger(steps) || steps < 1) return fail(context, '--steps must be a positive whole number.')
        if (!preview) {
          const stop = productionStop(context, app, 'migrate:rollback')
          if (stop !== undefined) return stop
        }
        const migrator = migratorOf(connectionOf(app, context), directoryOf(app, options.migrations, DEFAULT_MIGRATIONS))
        const result = await migrator.rollback({ steps, dryRun: preview })
        context.output.result({ ran: result.ran, sql: result.sql })
        if (preview) {
          if (result.sql.length === 0) context.output.line('Nothing to roll back.')
          else printSql(context, result)
        } else if (result.ran.length === 0) {
          context.output.line('Nothing to roll back.')
        } else {
          for (const name of result.ran) context.output.success(`Rolled back ${name}`)
        }
        return 0
      }),
    },
  }

  const status: DatabaseCommand = {
    kind: 'command',
    name: 'migrate:status',
    description: 'Show which migrations ran',
    definition: {
      description: 'Show which migrations ran, in which batch and when',
      flags: { connection },
      run: guarded(async (context) => {
        const app = await context.app()
        const migrator = migratorOf(connectionOf(app, context), directoryOf(app, options.migrations, DEFAULT_MIGRATIONS))
        const entries = (await migrator.status()).map((entry) => ({
          name: entry.name,
          batch: entry.batch ?? null,
          ranAt: entry.ranAt?.toString() ?? null,
        }))
        context.output.result(entries)
        if (entries.length === 0) context.output.line('No migrations found.')
        else context.output.table(entries.map((entry) => ({ name: entry.name, batch: entry.batch ?? '-', 'ran at': entry.ranAt ?? 'pending' })), ['name', 'batch', 'ran at'])
        return 0
      }),
    },
  }

  const seed: DatabaseCommand = {
    kind: 'command',
    name: 'db:seed',
    description: 'Run the database seeders',
    definition: {
      description: 'Run every seeder in name order, or only --class',
      flags: { class: { type: 'string', description: 'Run one seeder (file name without extension)' }, force, connection },
      run: guarded(async (context) => {
        const app = await context.app()
        const stop = productionStop(context, app, 'db:seed')
        if (stop !== undefined) return stop
        const directory = directoryOf(app, options.seeders, DEFAULT_SEEDERS)
        const files = sourceFiles(directory)
        const only = context.flags.class
        const selected = typeof only === 'string' && only !== '' ? files.filter((file) => baseName(file) === only) : files
        if (typeof only === 'string' && only !== '' && selected.length === 0) {
          return fail(context, `Seeder "${only}" was not found in ${directory}.`)
        }
        const db = connectionOf(app, context)
        const ran: string[] = []
        for (const file of selected) {
          await (await loadSeeder(directory, file)).run(db)
          ran.push(baseName(file))
          context.output.success(`Seeded ${baseName(file)}`)
        }
        context.output.result({ ran })
        if (ran.length === 0) context.output.line('Nothing to seed.')
        return 0
      }),
    },
  }

  const wipeCommand: DatabaseCommand = {
    kind: 'command',
    name: 'db:wipe',
    description: 'Drop every table of a connection',
    definition: {
      description: 'Drop every table of a connection, including the migrations table',
      flags: { force, connection },
      run: guarded(async (context) => {
        const app = await context.app()
        const stop = productionStop(context, app, 'db:wipe')
        if (stop !== undefined) return stop
        const db = connectionOf(app, context)
        if (context.flags.force !== true && !(await context.confirm(`Drop every table on "${db.name}"?`))) {
          return fail(context, 'Cancelled: nothing was dropped.')
        }
        const dropped = await wipe(db)
        context.output.result({ dropped })
        context.output.success(dropped.length === 0 ? 'No tables to drop.' : `Dropped ${dropped.length} table(s).`)
        return 0
      }),
    },
  }

  const importLaravel: DatabaseCommand = {
    kind: 'command',
    name: 'db:import-laravel',
    description: 'Convert Laravel migrations into Factoria migrations',
    definition: {
      description: 'Convert the .php migrations of a Laravel app into Factoria migrations; unsupported lines become TODO comments',
      flags: { from: { type: 'string', description: 'The Laravel database/migrations directory' } },
      run: guarded(async (context) => {
        const app = await context.app()
        if (typeof context.flags.from !== 'string') return fail(context, 'Pass --from <laravel-app>/database/migrations.')
        const source = resolve(app.rootDir, context.flags.from)
        const target = resolve(app.rootDir, options.migrations ?? 'database/migrations')
        if (!existsSync(source)) return fail(context, `${source} does not exist.`)
        mkdirSync(target, { recursive: true })
        const written: string[] = []
        const unsupported: string[] = []
        for (const file of readdirSync(source).filter((name) => name.endsWith('.php')).toSorted()) {
          const out = join(target, laravelMigrationName(file))
          if (existsSync(out)) return fail(context, `${out} already exists; db:import-laravel never overwrites files.`)
          const result = importLaravelMigration(readFileSync(join(source, file), 'utf8'))
          writeFileSync(out, result.source, { flag: 'wx' })
          written.push(out)
          unsupported.push(...result.unsupported.map((line) => `${file}: ${line}`))
        }
        for (const line of unsupported) context.output.warn(`Not converted: ${line}`)
        context.output.result({ written, unsupported })
        context.output.success(`Imported ${written.length} migration(s)${unsupported.length === 0 ? '.' : `; ${unsupported.length} line(s) need review (TODO(laravel)).`}`)
        return 0
      }),
    },
  }

  const backup: DatabaseCommand = {
    kind: 'command',
    name: 'db:backup',
    description: 'Dump a database to a backup file',
    definition: {
      description: 'Dump a connection to <connection>-<timestamp>.sql (.sql.gz with --gzip); --keep N deletes older dumps of that connection',
      flags: {
        connection,
        output: { type: 'string', description: 'Directory for the dump (default storage/backups)' },
        gzip: { type: 'boolean', description: 'Compress the dump with gzip' },
        keep: { type: 'number', description: 'Keep the newest N dumps of this connection and delete older ones' },
      },
      run: guarded(async (context) => {
        const app = await context.app()
        const manager = app.container.make('db') as DatabaseManager
        const requested = typeof context.flags.connection === 'string' && context.flags.connection !== '' ? context.flags.connection : undefined
        const found = connectionConfigOf(manager, requested)
        if (found === undefined) return fail(context, `There is no database connection named "${requested ?? manager.name}".`)
        const output = typeof context.flags.output === 'string' && context.flags.output !== '' ? context.flags.output : 'storage/backups'
        const keep = typeof context.flags.keep === 'number' ? context.flags.keep : undefined
        const result = await backupDatabase({
          name: found.name,
          config: found.config,
          output: resolve(app.rootDir, output),
          gzip: context.flags.gzip === true,
          ...(keep === undefined ? {} : { keep }),
        })
        context.output.result(result)
        context.output.success(`Backed up ${found.name} to ${result.file}${result.pruned.length === 0 ? '' : `; deleted ${result.pruned.length} older dump(s).`}`)
        return 0
      }),
    },
  }

  return [migrate, rollback, status, seed, wipeCommand, importLaravel, backup]
}
