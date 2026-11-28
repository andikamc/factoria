import { FactoriaError } from '@factoria-js/core'
import { createDialect, fromDriverValue } from '@factoria-js/database'
import type { ColumnDefinition, ColumnType, DbValue, Dialect } from '@factoria-js/database'

function lengthOf(column: ColumnDefinition, fallback = 255): number {
  return column.length ?? fallback
}

function precisionOf(column: ColumnDefinition): string {
  const [precision, scale] = column.precision ?? [8, 2]
  return `${precision}, ${scale}`
}

/** SQL Server type for a schema-builder column. */
export function mssqlColumnSql(column: ColumnDefinition): string {
  switch (column.type) {
    case 'increments':
      return 'int identity(1,1)'
    case 'bigIncrements':
      return 'bigint identity(1,1)'
    case 'integer':
      return 'int'
    case 'bigInteger':
      return 'bigint'
    case 'decimal':
      return `decimal(${precisionOf(column)})`
    case 'float':
      return 'float'
    case 'boolean':
      return 'bit'
    case 'string':
      return `nvarchar(${lengthOf(column)})`
    case 'text':
    case 'json':
      return 'nvarchar(max)'
    case 'uuid':
      return 'uniqueidentifier'
    case 'binary':
      return 'varbinary(max)'
    case 'date':
      return 'date'
    case 'datetime':
      return 'datetime2(6)'
    case 'timestamptz':
      return 'datetimeoffset(6)'
    default:
      throw new FactoriaError('FCT_E075', `Unknown column type "${String(column.type)}".`)
  }
}

/** Instant → `datetimeoffset` text in UTC with microseconds (SQL Server keeps up to 100 ns). */
function instantText(value: Temporal.Instant): string {
  return value.toString({ timeZone: 'UTC', smallestUnit: 'microsecond' })
}

function toDriver(value: DbValue): unknown {
  if (value instanceof Temporal.Instant) return instantText(value)
  if (value instanceof Temporal.PlainDateTime) return value.toString({ smallestUnit: 'microsecond' })
  if (value instanceof Temporal.PlainDate) return value.toString()
  return value
}

function fromDriver(value: unknown, type?: ColumnType): DbValue {
  return fromDriverValue(value, type)
}

const base = createDialect({
  name: 'mssql',
  quote: '"',
  placeholder: (index) => `@p${index + 1}`,
  // `OUTPUT inserted.*` gives the generated rows back; the builder takes them as RETURNING rows.
  supportsReturning: true,
  transactionalDdl: true,
  columnType: mssqlColumnSql,
  toDriver,
  fromDriver,
})

/** `[name]`; rejects anything but a plain name (FCT_E075). */
function q(name: string): string {
  return base.quoteIdentifier(name).replaceAll(/"([^"]*)"/g, '[$1]')
}

/**
 * A validated single plain name, unquoted (for `sp_rename`'s new name). The base check also accepts
 * `table.column`, which `sp_rename` would store as a column literally named `table.column`, so a dot is refused.
 */
function checked(name: string): string {
  base.quoteIdentifier(name)
  if (name.includes('.')) throw new FactoriaError('FCT_E075', `"${name}" is not a plain column name; a new name cannot contain a dot.`)
  return name
}

/**
 * The SQL Server dialect. Identifiers are bracket-quoted (`[users]`), which works whatever
 * `QUOTED_IDENTIFIER` is set to. Pagination is `OFFSET … ROWS FETCH NEXT … ROWS ONLY`, which needs an ORDER BY,
 * so an unordered query gets `order by (select null)`. Inserts use `OUTPUT inserted.*` (ADR 0014).
 */
export const mssqlDialect: Dialect = Object.freeze({
  ...base,
  quoteIdentifier: q,
  paginate(sql: string, limit: number | undefined, offset: number | undefined, bind: (value: DbValue) => string, hasOrderBy: boolean): string {
    if (limit === undefined && offset === undefined) return sql
    let out = hasOrderBy ? sql : `${sql} order by (select null)`
    out += ` offset ${bind(offset ?? 0)} rows`
    if (limit !== undefined) out += ` fetch next ${bind(limit)} rows only`
    return out
  },
  compileInsert(table: string, columns: readonly string[], tuples: readonly string[]): string {
    return `insert into ${table} (${columns.join(', ')}) output inserted.* values ${tuples.join(', ')}`
  },
  // Schema hooks (ADR 0014). Names reach these hooks unquoted; `q()` validates them as plain names first, so
  // embedding them in the N'…' literals below cannot inject SQL.
  schemaCatalog(table: string) {
    return {
      hasTable: 'select name from sys.tables where schema_id = schema_id() and name = @p1',
      columns: 'select column_name as name, data_type as type, is_nullable as nullable from information_schema.columns where table_schema = schema_name() and table_name = @p1 order by ordinal_position',
      bindings: [table],
    }
  },
  addColumnSql: (quotedTable: string, columnSql: string): string => `alter table ${quotedTable} add ${columnSql}`,
  dropColumnSql(table: string, column: string): string {
    const t = q(table)
    const c = q(column)
    // A column with a DEFAULT owns a generated default constraint, which must go first.
    return (
      `declare @fct_default sysname, @fct_sql nvarchar(max); select @fct_default = d.name from sys.default_constraints d join sys.columns c on c.object_id = d.parent_object_id and c.column_id = d.parent_column_id where d.parent_object_id = object_id(N'${t}') and c.name = N'${column}'; ` +
      // QUOTENAME escapes a `]` in a constraint someone created by hand. EXEC() accepts only literals and
      // variables, not a function call, so the statement is built into a variable first.
      `if @fct_default is not null begin set @fct_sql = N'alter table ${t} drop constraint ' + quotename(@fct_default); exec sp_executesql @fct_sql end; alter table ${t} drop column ${c}`
    )
  },
  renameColumnSql: (table: string, from: string, to: string): string => `exec sp_rename N'${q(table)}.${q(from)}', N'${checked(to)}', N'COLUMN'`,
  dropIndexSql: (table: string, name: string): string => `drop index if exists ${q(name)} on ${q(table)}`,
})
