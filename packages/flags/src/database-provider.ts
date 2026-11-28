import type { Database, DbValue, Row } from '@factoria-js/database/contracts'
import type { DatabaseFlagProvider, DatabaseProviderOptions, FlagRecord, FlagRule } from './contracts.ts'

const OPERATORS = new Set(['equals', 'notEquals', 'in', 'notIn', 'contains', 'startsWith', 'endsWith', 'gt', 'gte', 'lt', 'lte'])

function parseJson(value: DbValue | undefined): unknown {
  if (typeof value !== 'string') return value ?? undefined
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function toRules(value: unknown): readonly FlagRule[] {
  if (!Array.isArray(value)) return []
  const rules: FlagRule[] = []
  for (const entry of value as unknown[]) {
    if (isRecord(entry) && typeof entry.attribute === 'string' && typeof entry.operator === 'string' && OPERATORS.has(entry.operator) && typeof entry.variant === 'string') {
      rules.push({ attribute: entry.attribute, operator: entry.operator as FlagRule['operator'], value: entry.value, variant: entry.variant })
    }
  }
  return rules
}

function toRecord(row: Row): FlagRecord {
  const percent = Number(row.rollout_percent)
  const variants = parseJson(row.variants)
  return {
    key: String(row.key),
    enabled: row.enabled === true || row.enabled === 1 || row.enabled === 1n,
    rolloutPercent: Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0,
    variants: isRecord(variants) ? variants : {},
    rules: toRules(parseJson(row.rules)),
  }
}

/**
 * Flags in a SQL table: `factoria_feature_flags(key, enabled, rollout_percent, variants JSON, rules JSON)`.
 * The table is created on first use. Rows are read on every evaluation, so a change in the table takes
 * effect immediately in every process.
 */
export function createDatabaseFlagProvider(options: DatabaseProviderOptions): DatabaseFlagProvider {
  const table = options.table ?? 'factoria_feature_flags'
  let ready: Promise<void> | undefined

  async function create(db: Database): Promise<void> {
    if (await db.schema.hasTable(table)) return
    const before = db.schema.toSQL().length
    db.schema.createTable(table, (t) => {
      t.string('key', 255).primary()
      t.boolean('enabled').default(false)
      t.integer('rollout_percent').default(0)
      t.json('variants').nullable()
      t.json('rules').nullable()
    })
    try {
      for (const statement of db.schema.toSQL().slice(before)) await db.rawQuery(statement)
    } catch (error) {
      // Another process may have created it between the check and the statement.
      if (!(await db.schema.hasTable(table))) throw error
    }
  }

  async function open(): Promise<Database> {
    const db = options.database()
    ready ??= create(db).catch((error: unknown) => {
      ready = undefined
      throw error
    })
    await ready
    return db
  }

  const provider: DatabaseFlagProvider = {
    async find(key) {
      const row = await (await open()).from(table).where('key', key).first()
      return row === undefined ? undefined : toRecord(row)
    },

    async save(flag) {
      const db = await open()
      const existing = await provider.find(flag.key)
      const next: FlagRecord = {
        key: flag.key,
        enabled: flag.enabled ?? existing?.enabled ?? false,
        rolloutPercent: Math.min(100, Math.max(0, Math.round(flag.rolloutPercent ?? existing?.rolloutPercent ?? 0))),
        variants: flag.variants ?? existing?.variants ?? {},
        rules: flag.rules ?? existing?.rules ?? [],
      }
      const values = { enabled: next.enabled, rollout_percent: next.rolloutPercent, variants: JSON.stringify(next.variants), rules: JSON.stringify(next.rules) }
      if (existing === undefined) await db.from(table).insert({ key: next.key, ...values })
      else await db.from(table).where('key', next.key).update(values)
      return next
    },

    async delete(key) {
      await (await open()).from(table).where('key', key).delete()
    },
  }
  return provider
}
