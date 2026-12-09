import { readdirSync } from '@factoria-js/support/fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FactoriaError } from '@factoria-js/core'
import type { Lazy } from '@factoria-js/core'
import type {
  Database,
  DbValue,
  Dialect,
  Migration,
  MigrationContext,
  MigrationRunOptions,
  MigrationRunResult,
  MigrationStatus,
  Migrator,
  Queryable,
  SafetyViolation,
  Seeder,
} from './contracts.ts'
import { createSchemaBuilder } from './schema.ts'
import type { SchemaOperation } from './schema.ts'

const TABLE = 'factoria_migrations'

/** Declares a migration. `transaction: false` is needed for PostgreSQL `CONCURRENTLY`. */
export function defineMigration(migration: Omit<Migration, 'kind'>): Migration {
  return Object.freeze({ kind: 'migration', ...migration })
}

/** Declares a seeder for `fct db:seed`. */
export function defineSeeder(seeder: Omit<Seeder, 'kind'>): Seeder {
  return Object.freeze({ kind: 'seeder', ...seeder })
}

export interface MigratorOptions {
  readonly database: Database
  /** Migrations by name (run in name order), or a directory of `*.ts`/`*.js` files exporting one by default. */
  readonly migrations: Readonly<Record<string, Lazy<Migration>>> | string
}

async function resolveMigration(source: Lazy<Migration>): Promise<Migration> {
  const value = typeof source === 'function' ? await (source as () => unknown)() : source
  const migration = (value as { default?: unknown } | null)?.default ?? value
  if ((migration as { kind?: unknown } | null)?.kind !== 'migration') throw new FactoriaError('FCT_E075', 'A migration must be made with defineMigration().')
  return migration as Migration
}

function loadDirectory(directory: string): Record<string, Lazy<Migration>> {
  const out: Record<string, Lazy<Migration>> = {}
  for (const file of readdirSync(directory).toSorted()) {
    if (!file.endsWith('.ts') && !file.endsWith('.js')) continue
    if (file.endsWith('.d.ts')) continue
    out[file.slice(0, file.lastIndexOf('.'))] = () => import(pathToFileURL(join(directory, file)).href) as Promise<{ default: Migration }>
  }
  return out
}

/**
 * Safety rules (#5) checked before anything runs. A rule is waived for one migration by
 * `safetyAssured(reason)`.
 */
function violations(dialect: Dialect, name: string, operations: readonly SchemaOperation[], transactional: boolean): SafetyViolation[] {
  const created = new Set(operations.filter((operation) => operation.kind === 'createTable').map((operation) => (operation as { table: string }).table))
  const found: SafetyViolation[] = []
  for (const operation of operations) {
    const statement = operation.sql.join('; ')
    if (dialect.name === 'postgres' && operation.kind === 'createIndex' && !operation.concurrently && !created.has(operation.table)) {
      found.push({
        migration: name,
        statement,
        rule: 'non-concurrent-index',
        suggestion: `Build the index without locking writes: createIndex('${operation.table}', …, { concurrently: true }) in a migration with transaction: false.`,
      })
    }
    if (dialect.name === 'postgres' && operation.kind === 'createIndex' && operation.concurrently && transactional) {
      found.push({ migration: name, statement, rule: 'concurrent-index-in-transaction', suggestion: 'CREATE INDEX CONCURRENTLY cannot run in a transaction: set transaction: false on this migration.' })
    }
    if (dialect.name !== 'sqlite' && operation.kind === 'dropColumn') {
      found.push({ migration: name, statement, rule: 'drop-column', suggestion: `Stop reading "${operation.column}" in a deploy first, then drop it in a later migration and call safetyAssured(reason).` })
    }
    if (dialect.name !== 'sqlite' && operation.kind === 'renameColumn') {
      found.push({ migration: name, statement, rule: 'rename-column', suggestion: `Add the new column "${operation.to}", copy the data and switch reads, then drop "${operation.from}" later; or call safetyAssured(reason).` })
    }
  }
  return found
}

interface Planned {
  readonly name: string
  readonly migration: Migration
  readonly statements: readonly string[]
  readonly operations: readonly SchemaOperation[]
  readonly assured: string | undefined
  /** Raw queries the migration ran through `db` while planning; replayed in order at run time. */
  readonly run: (db: Queryable) => Promise<void>
}

/**
 * Plans a migration direction by running it against a recording context: schema calls are
 * collected, `db.query` calls are deferred, so dry runs and safety checks see everything first.
 */
async function plan(dialect: Dialect, name: string, migration: Migration, direction: 'up' | 'down'): Promise<Planned> {
  const recorder: Queryable = { dialect, query: () => Promise.reject(new Error('unused')), stream: () => ({ async *[Symbol.asyncIterator]() {} }) }
  const schema = createSchemaBuilder(dialect, recorder)
  const steps: ({ readonly kind: 'ddl'; readonly index: number } | { readonly kind: 'query'; readonly sql: string; readonly bindings: readonly DbValue[] })[] = []
  let flushed = 0
  const flushDdl = (): void => {
    for (; flushed < schema.operations.length; flushed++) steps.push({ kind: 'ddl', index: flushed })
  }
  let assured: string | undefined
  const context: MigrationContext = {
    schema,
    db: {
      dialect,
      query: (sql, bindings = []) => {
        flushDdl()
        steps.push({ kind: 'query', sql, bindings })
        return Promise.resolve({ rows: [], rowCount: 0, insertId: undefined })
      },
      stream: () => ({ async *[Symbol.asyncIterator]() {} }),
    },
    safetyAssured: (reason) => {
      if (reason.trim() === '') throw new FactoriaError('FCT_E072', 'safetyAssured() needs a reason.')
      assured = reason
    },
  }
  await migration[direction](context)
  flushDdl()
  const operations = [...schema.operations]
  return {
    name,
    migration,
    operations,
    statements: steps.flatMap((step) => (step.kind === 'ddl' ? (operations[step.index]?.sql ?? []) : [step.sql])),
    assured,
    run: async (db) => {
      for (const step of steps) {
        if (step.kind === 'query') await db.query(step.sql, step.bindings)
        else for (const sql of operations[step.index]?.sql ?? []) await db.query(sql)
      }
    },
  }
}

/** Runs migrations on one connection, recording them in `factoria_migrations`. */
export function createMigrator(options: MigratorOptions): Migrator {
  const db = options.database
  const sources = typeof options.migrations === 'string' ? loadDirectory(options.migrations) : options.migrations
  const names = Object.keys(sources).toSorted()
  const q = (name: string): string => db.dialect.quoteIdentifier(name)
  const p = (index: number): string => db.dialect.placeholder(index)

  const ensureTable = async (): Promise<void> => {
    if (await db.schema.hasTable(TABLE)) return
    await db.rawQuery(`create table ${q(TABLE)} (${q('name')} varchar(255) primary key, ${q('batch')} integer not null, ${q('ran_at')} varchar(40) not null)`)
  }

  const recorded = async (): Promise<Map<string, { batch: number; ranAt: string }>> => {
    if (!(await db.schema.hasTable(TABLE))) return new Map()
    const rows = (await db.rawQuery(`select ${q('name')}, ${q('batch')}, ${q('ran_at')} from ${q(TABLE)}`)).rows
    return new Map(rows.map((row) => [String(row.name), { batch: Number(row.batch), ranAt: String(row.ran_at) }]))
  }

  const execute = async (planned: Planned, direction: 'up' | 'down', batch: number): Promise<void> => {
    const preamble = db.dialect.migrationPreamble()
    const record = async (target: Queryable): Promise<void> => {
      if (direction === 'up') await target.query(`insert into ${q(TABLE)} (${q('name')}, ${q('batch')}, ${q('ran_at')}) values (${p(0)}, ${p(1)}, ${p(2)})`, [planned.name, batch, Temporal.Now.instant().toString()])
      else await target.query(`delete from ${q(TABLE)} where ${q('name')} = ${p(0)}`, [planned.name])
    }
    if (db.dialect.transactionalDdl && planned.migration.transaction !== false) {
      await db.transaction(async (trx) => {
        if (preamble !== undefined) await trx.query(preamble)
        await planned.run(trx)
        await record(trx)
      })
      return
    }
    if (preamble !== undefined) await db.query(preamble)
    await planned.run(db)
    await record(db)
  }

  const runBatch = async (targets: readonly string[], direction: 'up' | 'down', batch: number, runOptions: MigrationRunOptions): Promise<MigrationRunResult> => {
    const plans: Planned[] = []
    for (const name of targets) {
      const source = sources[name]
      if (source === undefined) throw new FactoriaError('FCT_E075', `Migration "${name}" is recorded but its file is missing.`)
      plans.push(await plan(db.dialect, name, await resolveMigration(source), direction))
    }
    if (direction === 'up') {
      const unsafe = plans.flatMap((planned) => (planned.assured === undefined ? violations(db.dialect, planned.name, planned.operations, db.dialect.transactionalDdl && planned.migration.transaction !== false) : []))
      if (unsafe.length > 0) {
        const lines = unsafe.map((violation) => `- ${violation.migration}: ${violation.rule}. ${violation.suggestion}`).join('\n')
        throw new FactoriaError('FCT_E072', `Unsafe migration operations; nothing was run:\n${lines}`, { meta: { violations: unsafe } })
      }
    }
    const sql = plans.map((planned) => ({ migration: planned.name, statements: planned.statements }))
    if (runOptions.dryRun === true) return { ran: [], sql }
    await ensureTable()
    const ran: string[] = []
    for (const planned of plans) {
      await execute(planned, direction, batch)
      ran.push(planned.name)
    }
    return { ran, sql }
  }

  return {
    async status(): Promise<readonly MigrationStatus[]> {
      const done = await recorded()
      return names.map((name) => {
        const entry = done.get(name)
        return { name, batch: entry?.batch, ranAt: entry === undefined ? undefined : Temporal.Instant.from(entry.ranAt) }
      })
    },
    async migrate(runOptions: MigrationRunOptions = {}): Promise<MigrationRunResult> {
      const done = await recorded()
      const pending = names.filter((name) => !done.has(name))
      const batch = Math.max(0, ...[...done.values()].map((entry) => entry.batch)) + 1
      return runBatch(pending, 'up', batch, runOptions)
    },
    async rollback(runOptions: MigrationRunOptions & { readonly steps?: number } = {}): Promise<MigrationRunResult> {
      const done = await recorded()
      const batches = [...new Set([...done.values()].map((entry) => entry.batch))].toSorted((a, b) => b - a).slice(0, runOptions.steps ?? 1)
      const targets = [...done.entries()].filter(([, entry]) => batches.includes(entry.batch)).map(([name]) => name).toSorted().toReversed()
      return runBatch(targets, 'down', 0, runOptions)
    },
    async reset(runOptions: MigrationRunOptions = {}): Promise<MigrationRunResult> {
      const done = await recorded()
      const targets = [...done.keys()].toSorted().toReversed()
      return runBatch(targets, 'down', 0, runOptions)
    },
  }
}
