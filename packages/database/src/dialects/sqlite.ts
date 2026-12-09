import type { ColumnDefinition, ColumnType, DbValue } from '../contracts.ts'
import { createDialect, enumLiterals, fromDriverValue, lengthOf, notSupported, precisionOf, quoteWith } from './base.ts'

/** SQLite has one writer and no row locks, so there is no clause to add. */
function rowLock(): string {
  return ''
}

/** SQLite declared types: the names are kept so `columns()` and the Temporal mapping can read them back. */
function columnType(column: ColumnDefinition): string {
  switch (column.type) {
    case 'increments':
    case 'bigIncrements':
      return 'integer'
    case 'integer':
      return 'integer'
    case 'bigInteger':
      return 'bigint'
    case 'decimal':
      return `numeric(${precisionOf(column)})`
    case 'float':
      return 'real'
    case 'boolean':
      return 'boolean'
    case 'string':
      return `varchar(${lengthOf(column)})`
    case 'text':
      return 'text'
    case 'json':
      return 'json'
    case 'uuid':
      return 'uuid'
    case 'binary':
      return 'blob'
    case 'date':
      return 'date'
    case 'datetime':
      return 'datetime'
    case 'timestamptz':
      return 'timestamptz'
    // SQLite has no enum type: text restricted by a column CHECK to the listed values.
    case 'enum':
      return `text check (${quoteWith(column.name, '"')} in (${enumLiterals(column.enumValues ?? []).join(', ')}))`
    case 'vector':
      throw notSupported('sqlite', 'vector columns (pgvector)')
  }
}

/** Temporal values are stored as ISO text; booleans as 0/1; bytes as BLOB. */
function toDriver(value: DbValue, _type?: ColumnType): unknown {
  if (value instanceof Temporal.Instant) return value.toString({ smallestUnit: 'microsecond' })
  if (value instanceof Temporal.PlainDateTime) return value.toString({ smallestUnit: 'microsecond' })
  if (value instanceof Temporal.PlainDate) return value.toString()
  if (typeof value === 'boolean') return value ? 1 : 0
  return value
}

/**
 * Maps a SQLite declared column type (`pragma table_info` / `stmt.columns()`) to a ColumnType,
 * so values in a `date` or `timestamptz` column come back as Temporal values.
 */
export function sqliteColumnType(declared: string | null | undefined): ColumnType | undefined {
  if (declared === null || declared === undefined) return undefined
  const type = declared.toLowerCase()
  if (type === 'date') return 'date'
  if (type === 'datetime' || type === 'timestamp') return 'datetime'
  if (type === 'timestamptz') return 'timestamptz'
  if (type === 'boolean' || type === 'bool') return 'boolean'
  if (type === 'json') return 'json'
  if (type === 'bigint') return 'bigInteger'
  return undefined
}

/** SQLite: `?` placeholders, RETURNING (3.35+), transactional DDL. */
export const sqliteDialect = createDialect({
  name: 'sqlite',
  quote: '"',
  placeholder: () => '?',
  supportsReturning: true,
  transactionalDdl: true,
  columnType,
  toDriver,
  fromDriver: (value, type) => fromDriverValue(value, type),
  rowLock,
})
