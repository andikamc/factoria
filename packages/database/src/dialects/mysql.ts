import type { ColumnDefinition, ColumnType, DbValue, Dialect, RowLockMode, RowLockOptions } from '../contracts.ts'
import { createDialect, enumLiterals, fromDriverValue, lengthOf, notSupported, precisionOf, temporalOrText } from './base.ts'

/**
 * `for update` / `for share` with MySQL 8 and MariaDB modifiers. A plain share lock uses `lock in share mode`, which
 * both servers accept; a share lock with SKIP LOCKED or NOWAIT needs `for share`.
 */
function rowLock(mode: RowLockMode, options: RowLockOptions): string {
  if (options.of !== undefined) throw notSupported('mysql', 'forUpdate({ of }), which locks the rows of one joined table')
  const wait = options.noWait === true ? ' nowait' : options.skipLocked === true ? ' skip locked' : ''
  if (mode === 'share') return wait === '' ? ' lock in share mode' : ` for share${wait}`
  return ` for update${wait}`
}

function columnType(column: ColumnDefinition): string {
  switch (column.type) {
    // Signed, like integer()/bigInteger(): MySQL refuses a foreign key between signed and unsigned columns.
    case 'increments':
      return 'int auto_increment'
    case 'bigIncrements':
      return 'bigint auto_increment'
    case 'integer':
      return 'int'
    case 'bigInteger':
      return 'bigint'
    case 'decimal':
      return `decimal(${precisionOf(column)})`
    case 'float':
      return 'double'
    case 'boolean':
      return 'tinyint(1)'
    case 'string':
      return `varchar(${lengthOf(column)})`
    case 'text':
      return 'text'
    case 'json':
      return 'json'
    case 'uuid':
      return 'char(36)'
    case 'binary':
      return 'blob'
    case 'date':
      return 'date'
    case 'datetime':
      return 'datetime(6)'
    // TIMESTAMP is MySQL's zone-aware type (UTC on disk, session time zone UTC). Its range ends at
    // 2038-01-19; use datetime(6) and Temporal.PlainDateTime for later values.
    case 'timestamptz':
      return 'timestamp(6)'
    // A native ENUM with the listed values; the schema builder's enum() always supplies them.
    case 'enum':
      return `enum(${enumLiterals(column.enumValues ?? [], true).join(', ')})`
    case 'vector':
      throw notSupported('mysql', 'vector columns (pgvector)')
  }
}

/** `YYYY-MM-DD HH:MM:SS.ffffff`, the literal MySQL accepts for datetime(6). */
function mysqlDateTime(value: Temporal.PlainDateTime): string {
  return value.toString({ smallestUnit: 'microsecond' }).replace('T', ' ')
}

/**
 * The MySQL dialect for a session time zone (a Temporal zone: `UTC`, an offset such as `+07:00`, or an IANA
 * name). TIMESTAMP text from the server is wall time in the session zone, so it is read as an instant in
 * that zone, and an instant is written as wall time in that zone. Everything else does not depend on it.
 */
export function mysqlDialectFor(timeZone: string): Dialect {
  const toDriver = (value: DbValue, _type?: ColumnType): unknown => {
    if (value instanceof Temporal.Instant) return mysqlDateTime(value.toZonedDateTimeISO(timeZone).toPlainDateTime())
    if (value instanceof Temporal.PlainDateTime) return mysqlDateTime(value)
    if (value instanceof Temporal.PlainDate) return value.toString()
    if (typeof value === 'boolean') return value ? 1 : 0
    if (typeof value === 'bigint') return value.toString()
    return value
  }
  // MySQL zero/invalid dates are returned as their text, like mysql2 `dateStrings`, instead of failing the query.
  const fromDriver = (value: unknown, type?: ColumnType): DbValue =>
    type === 'timestamptz' && typeof value === 'string' && timeZone !== 'UTC'
      ? temporalOrText(value, () => Temporal.PlainDateTime.from(value).toZonedDateTime(timeZone).toInstant())
      : fromDriverValue(value, type)
  return createDialect({
    name: 'mysql',
    quote: '`',
    placeholder: () => '?',
    supportsReturning: false,
    transactionalDdl: false,
    columnType,
    toDriver,
    rowLock,
    // UTC keeps the shared conversion, so the default dialect is exactly what it was.
    ...(timeZone === 'UTC' ? {} : { fromDriver }),
  })
}

/** MySQL (also used for MariaDB servers): `?` placeholders, no RETURNING (insertId), implicit commits on DDL; UTC sessions. */
export const mysqlDialect = mysqlDialectFor('UTC')
