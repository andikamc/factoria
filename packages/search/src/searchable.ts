import { FactoriaError } from '@factoria-js/core'
import type { Database, DbValue } from '@factoria-js/database'
import type { ModelCtor, ModelInstance } from '@factoria-js/orm'
import type { SearchBuilder, SearchDocument, SearchDriver, SearchIndexDefinition, SearchPage, Searchable, SearchableOptions } from './contracts.ts'

const OUTBOX = 'factoria_search_outbox'

export interface SearchableSetup {
  readonly driver: SearchDriver
  /** The database that holds the outbox and the model table. */
  readonly database: () => Database
  /** Index name; default the model's table. */
  readonly name?: string
}

/**
 * Creates the outbox table once. Runs on `client` when given: on SQLite a transaction holds the only
 * connection, so a query through the manager would wait for that transaction forever (deadlock).
 */
async function ensureOutbox(db: Database, client?: Pick<Database, 'rawQuery' | 'dialect'>): Promise<void> {
  const runner = client ?? db
  const q = (name: string): string => db.dialect.quoteIdentifier(name)
  if (outboxReady.has(db)) return
  const existing = db.dialect.name === 'sqlite'
    ? await runner.rawQuery(`select name from sqlite_master where type = 'table' and name = ${db.dialect.placeholder(0)}`, [OUTBOX])
    : await runner.rawQuery(`select table_name from information_schema.tables where table_name = ${db.dialect.placeholder(0)} and table_schema = ${db.dialect.name === 'postgres' ? 'current_schema()' : 'database()'}`, [OUTBOX])
  if (existing.rows.length > 0) {
    outboxReady.add(db)
    return
  }
  await runner.rawQuery(`create table ${q(OUTBOX)} (${q('id')} ${db.dialect.name === 'postgres' ? 'bigserial primary key' : db.dialect.name === 'mysql' ? 'bigint auto_increment primary key' : 'integer primary key autoincrement'}, ${q('index_name')} varchar(100) not null, ${q('record_id')} varchar(64) not null, ${q('operation')} varchar(10) not null)`)
  outboxReady.add(db)
}

const outboxReady = new WeakSet<Database>()

type Instance = ModelInstance & Record<string, unknown>

/**
 * Makes a model searchable. Index updates go through an outbox table: `queue()` writes
 * the update in the same transaction as the model, `flushOutbox()` applies it. A crash after commit
 * therefore never leaves the index behind; a rollback never indexes a row that does not exist.
 */
export function searchable<M extends ModelCtor>(model: M, options: SearchableOptions<keyof InstanceType<M> & string>, setup: SearchableSetup): Searchable<M> {
  const definition = model.definition
  const fields: Record<string, { weight: number }> = {}
  for (const [name, field] of Object.entries(options.fields)) {
    if (!(name in definition.columns)) throw new FactoriaError('FCT_E082', `${definition.table} has no attribute "${name}" to index.`)
    fields[name] = { weight: (field as { weight?: number } | undefined)?.weight ?? 1 }
  }
  for (const filter of options.filters ?? []) if (!(filter in definition.columns)) throw new FactoriaError('FCT_E082', `${definition.table} has no attribute "${filter}" to filter on.`)
  const index: SearchIndexDefinition = Object.freeze({ name: setup.name ?? definition.table, fields, filters: [...(options.filters ?? [])] })
  const pk = definition.primaryKey
  const query = (): { whereIn(attribute: string, values: unknown[]): { get(): Promise<Instance[]> }; withTrashed?(): unknown } =>
    (model as unknown as { query(): never }).query()

  const documentOf = (record: Instance): SearchDocument => ({
    id: String(record[pk]),
    fields: Object.fromEntries(Object.keys(fields).map((name) => [name, record[name] === null || record[name] === undefined ? '' : String(record[name])])),
    filters: Object.fromEntries(index.filters.map((name) => [name, (record[name] ?? null) as DbValue])),
  })

  /** Models for ids in hit order; soft-deleted models are not returned (they stay out of results). */
  const load = async (ids: readonly string[]): Promise<Instance[]> => {
    if (ids.length === 0) return []
    const found = await query().whereIn(pk, ids.map((id) => (typeof definition.columns[pk]?.type === 'string' && definition.columns[pk]?.type.includes('increments') ? Number(id) : id))).get()
    const byId = new Map(found.map((record) => [String(record[pk]), record]))
    return ids.map((id) => byId.get(id)).filter((record): record is Instance => record !== undefined)
  }

  const builder = (text: string, filters: Readonly<Record<string, DbValue>>): SearchBuilder<InstanceType<M>> => ({
    where: (filter, value) => {
      if (!index.filters.includes(filter)) throw new FactoriaError('FCT_E082', `"${filter}" is not a filter of the ${index.name} index; add it to filters.`)
      return builder(text, { ...filters, [filter]: value })
    },
    async paginate(page, perPage): Promise<SearchPage<InstanceType<M>>> {
      await setup.driver.ensureIndex(index)
      const hits = await setup.driver.search(index, { text, filters, limit: perPage, offset: (page - 1) * perPage })
      return { data: (await load(hits.ids)) as InstanceType<M>[], page, perPage, total: hits.total }
    },
    async get(limit = 20) {
      await setup.driver.ensureIndex(index)
      const hits = await setup.driver.search(index, { text, filters, limit, offset: 0 })
      return (await load(hits.ids)) as InstanceType<M>[]
    },
  })

  return {
    model,
    index,
    search: (text) => builder(text, {}),
    async queue(record, operation, client) {
      const db = setup.database()
      await ensureOutbox(db, client as Pick<Database, 'rawQuery' | 'dialect'> | undefined)
      await (client ?? db).from(OUTBOX).insert({ index_name: index.name, record_id: String((record as unknown as Instance)[pk]), operation })
    },
    async flushOutbox() {
      const db = setup.database()
      await ensureOutbox(db)
      await setup.driver.ensureIndex(index)
      const pending = await db.from(OUTBOX).where('index_name', index.name).orderBy('id').limit(500).get()
      if (pending.length === 0) return 0
      // Last operation per record wins, so replaying an outbox is idempotent.
      const latest = new Map<string, string>()
      for (const row of pending) latest.set(String(row.record_id), String(row.operation))
      const upserts = [...latest].filter(([, op]) => op === 'upsert').map(([id]) => id)
      const removals = [...latest].filter(([, op]) => op === 'remove').map(([id]) => id)
      const models = await load(upserts)
      await setup.driver.upsert(index, models.map(documentOf))
      // Rows deleted (or soft-deleted) since queueing are removed from the index too.
      const gone = upserts.filter((id) => !models.some((record) => String(record[pk]) === id))
      await setup.driver.remove(index, [...removals, ...gone])
      await db.from(OUTBOX).whereIn('id', pending.map((row) => row.id as DbValue)).delete()
      return pending.length
    },
    async importAll(chunkSize = 500) {
      await setup.driver.ensureIndex(index)
      await setup.driver.flush(index)
      let count = 0
      for await (const record of (model as unknown as { query(): { each(size: number): AsyncIterable<Instance> } }).query().each(chunkSize)) {
        await setup.driver.upsert(index, [documentOf(record)])
        count++
      }
      return count
    },
    async clear() {
      await setup.driver.ensureIndex(index)
      await setup.driver.flush(index)
    },
  }
}
