import { FactoriaError } from '@factoria-js/core'
import type { ColumnBuilder, ColumnDefinition, ColumnType, DbValue, Dialect, IndexOptions, Queryable, SchemaBuilder, TableBuilder } from './contracts.ts'
import { literal } from './dialects/base.ts'

/** One planned DDL operation, kept structured so the migrator can check it for safety. */
export type SchemaOperation =
  | { readonly kind: 'createTable'; readonly table: string; readonly sql: readonly string[] }
  | { readonly kind: 'dropTable'; readonly table: string; readonly sql: readonly string[] }
  | { readonly kind: 'addColumn'; readonly table: string; readonly columns: readonly ColumnDefinition[]; readonly sql: readonly string[] }
  | { readonly kind: 'dropColumn'; readonly table: string; readonly column: string; readonly sql: readonly string[] }
  | { readonly kind: 'renameColumn'; readonly table: string; readonly from: string; readonly to: string; readonly sql: readonly string[] }
  | { readonly kind: 'createIndex'; readonly table: string; readonly name: string; readonly concurrently: boolean; readonly sql: readonly string[] }
  | { readonly kind: 'dropIndex'; readonly table: string; readonly name: string; readonly concurrently: boolean; readonly sql: readonly string[] }
  | { readonly kind: 'raw'; readonly sql: readonly string[] }

interface MutableColumn {
  name: string
  type: ColumnType
  nullable: boolean
  unique: boolean
  primary: boolean
  default?: DbValue
  length?: number
  precision?: readonly [number, number]
  references?: { table: string; column: string; onDelete?: 'cascade' | 'restrict' | 'set null' }
}

function columnBuilder(column: MutableColumn): ColumnBuilder {
  const builder: ColumnBuilder = {
    nullable: () => ((column.nullable = true), builder),
    unique: () => ((column.unique = true), builder),
    primary: () => ((column.primary = true), builder),
    default: (value) => ((column.default = value), builder),
    references: (table, refColumn = 'id', onDelete) => {
      column.references = { table, column: refColumn, ...(onDelete === undefined ? {} : { onDelete }) }
      return builder
    },
  }
  return builder
}

function tableBuilder(columns: MutableColumn[]): TableBuilder {
  const add = (name: string, type: ColumnType, extra: Partial<MutableColumn> = {}): ColumnBuilder => {
    const column: MutableColumn = { name, type, nullable: false, unique: false, primary: type === 'increments' || type === 'bigIncrements', ...extra }
    columns.push(column)
    return columnBuilder(column)
  }
  return {
    increments: (name = 'id') => add(name, 'increments'),
    bigIncrements: (name = 'id') => add(name, 'bigIncrements'),
    integer: (name) => add(name, 'integer'),
    bigInteger: (name) => add(name, 'bigInteger'),
    decimal: (name, precision = 8, scale = 2) => add(name, 'decimal', { precision: [precision, scale] }),
    float: (name) => add(name, 'float'),
    boolean: (name) => add(name, 'boolean'),
    string: (name, length = 255) => add(name, 'string', { length }),
    text: (name) => add(name, 'text'),
    json: (name) => add(name, 'json'),
    uuid: (name) => add(name, 'uuid'),
    binary: (name) => add(name, 'binary'),
    date: (name) => add(name, 'date'),
    datetime: (name) => add(name, 'datetime'),
    timestamptz: (name) => add(name, 'timestamptz'),
    timestamps: () => {
      add('created_at', 'timestamptz', { nullable: true })
      add('updated_at', 'timestamptz', { nullable: true })
    },
  }
}

/** Column DDL: `"name" type [primary key] [not null] [unique] [default …] [references …]`. */
function columnSql(dialect: Dialect, column: ColumnDefinition): string {
  const q = (name: string): string => dialect.quoteIdentifier(name)
  const parts = [q(column.name), dialect.columnType(column)]
  const auto = column.type === 'increments' || column.type === 'bigIncrements'
  const defaultSql = column.default === undefined ? undefined : `default ${literal(column.default, dialect.name !== 'postgres')}`
  // Oracle only accepts DEFAULT before the inline constraints (ADR 0014).
  if (defaultSql !== undefined && dialect.defaultBeforeConstraints === true) parts.push(defaultSql)
  if (column.primary) parts.push(auto && dialect.name === 'sqlite' ? 'primary key autoincrement' : 'primary key')
  else if (!column.nullable) parts.push('not null')
  if (column.unique) parts.push('unique')
  if (defaultSql !== undefined && dialect.defaultBeforeConstraints !== true) parts.push(defaultSql)
  // MySQL parses an inline REFERENCES and silently ignores it (tested), so it gets a table-level FOREIGN KEY.
  if (column.references !== undefined && dialect.name !== 'mysql') parts.push(referenceSql(dialect, column))
  return parts.join(' ')
}

function referenceSql(dialect: Dialect, column: ColumnDefinition): string {
  const reference = column.references!
  const q = (name: string): string => dialect.quoteIdentifier(name)
  return `references ${q(reference.table)} (${q(reference.column)})${reference.onDelete === undefined ? '' : ` on delete ${reference.onDelete}`}`
}

/** Table-level `foreign key (…) references …` clauses, used by MySQL. */
function foreignKeys(dialect: Dialect, columns: readonly ColumnDefinition[]): string[] {
  if (dialect.name !== 'mysql') return []
  return columns.filter((column) => column.references !== undefined).map((column) => `foreign key (${dialect.quoteIdentifier(column.name)}) ${referenceSql(dialect, column)}`)
}

/** Catalog queries per engine, for `hasTable` and `columns`. */
function catalog(dialect: Dialect, table: string): { readonly hasTable: string; readonly columns: string; readonly bindings: readonly DbValue[] } {
  const p = (index: number): string => dialect.placeholder(index)
  if (dialect.schemaCatalog !== undefined) return dialect.schemaCatalog(table)
  if (dialect.name === 'sqlite') {
    return {
      hasTable: `select name from sqlite_master where type = 'table' and name = ${p(0)}`,
      columns: `select name, type, "notnull" as not_null, pk from pragma_table_info(${p(0)}) order by cid`,
      bindings: [table],
    }
  }
  if (dialect.name === 'mysql') {
    return {
      hasTable: `select table_name from information_schema.tables where table_schema = database() and table_name = ${p(0)}`,
      columns: `select column_name as name, column_type as type, is_nullable as nullable from information_schema.columns where table_schema = database() and table_name = ${p(0)} order by ordinal_position`,
      bindings: [table],
    }
  }
  return {
    hasTable: `select table_name from information_schema.tables where table_schema = current_schema() and table_name = ${p(0)}`,
    columns: `select column_name as name, data_type as type, is_nullable as nullable from information_schema.columns where table_schema = current_schema() and table_name = ${p(0)} order by ordinal_position`,
    bindings: [table],
  }
}

/** Laravel-style default index name: `posts_title_index`, `users_email_unique`. */
function indexName(table: string, columns: readonly string[], unique: boolean): string {
  return `${table}_${columns.join('_')}_${unique ? 'unique' : 'index'}`
}

export interface SchemaPlan extends SchemaBuilder {
  /** Planned operations, in order (for migration safety checks). */
  readonly operations: readonly SchemaOperation[]
  /** Clears the plan (after it ran). */
  clear(): void
}

/**
 * Creates a schema builder. Calls only plan DDL; `toSQL()` reads the plan. `hasTable` and
 * `columns` read the live catalog through `db`.
 */
export function createSchemaBuilder(dialect: Dialect, db: Queryable): SchemaPlan {
  const q = (name: string): string => dialect.quoteIdentifier(name)
  const operations: SchemaOperation[] = []

  const schema: SchemaPlan = {
    get operations() {
      return operations
    },
    clear() {
      operations.length = 0
    },
    createTable(name, build) {
      const columns: MutableColumn[] = []
      build(tableBuilder(columns))
      if (columns.length === 0) throw new FactoriaError('FCT_E075', `createTable("${name}") defines no columns.`)
      const definitions = [...columns.map((column) => columnSql(dialect, column)), ...foreignKeys(dialect, columns)]
      operations.push({ kind: 'createTable', table: name, sql: [`create table ${q(name)} (${definitions.join(', ')})`] })
      return schema
    },
    dropTable(name) {
      operations.push({ kind: 'dropTable', table: name, sql: [`drop table ${q(name)}`] })
      return schema
    },
    dropTableIfExists(name) {
      operations.push({ kind: 'dropTable', table: name, sql: [`drop table if exists ${q(name)}`] })
      return schema
    },
    addColumn(table, build) {
      const columns: MutableColumn[] = []
      build(tableBuilder(columns))
      // One ALTER per column: SQLite only accepts single-column ADD COLUMN.
      const add = (definition: string): string => (dialect.addColumnSql === undefined ? `alter table ${q(table)} add column ${definition}` : dialect.addColumnSql(q(table), definition))
      const sql = [...columns.map((column) => add(columnSql(dialect, column))), ...foreignKeys(dialect, columns).map((key) => `alter table ${q(table)} add ${key}`)]
      operations.push({ kind: 'addColumn', table, columns, sql })
      return schema
    },
    dropColumn(table, column) {
      const sql = dialect.dropColumnSql === undefined ? `alter table ${q(table)} drop column ${q(column)}` : dialect.dropColumnSql(table, column)
      operations.push({ kind: 'dropColumn', table, column, sql: [sql] })
      return schema
    },
    renameColumn(table, from, to) {
      const sql = dialect.renameColumnSql === undefined ? `alter table ${q(table)} rename column ${q(from)} to ${q(to)}` : dialect.renameColumnSql(table, from, to)
      operations.push({ kind: 'renameColumn', table, from, to, sql: [sql] })
      return schema
    },
    createIndex(table, columns, options: IndexOptions = {}) {
      const unique = options.unique === true
      const name = options.name ?? indexName(table, columns, unique)
      const concurrently = options.concurrently === true && dialect.name === 'postgres'
      const sql = `create ${unique ? 'unique ' : ''}index ${concurrently ? 'concurrently ' : ''}${q(name)} on ${q(table)} (${columns.map(q).join(', ')})`
      operations.push({ kind: 'createIndex', table, name, concurrently, sql: [sql] })
      return schema
    },
    dropIndex(table, name) {
      const sql = dialect.dropIndexSql !== undefined ? dialect.dropIndexSql(table, name) : dialect.name === 'mysql' ? `drop index ${q(name)} on ${q(table)}` : `drop index if exists ${q(name)}`
      operations.push({ kind: 'dropIndex', table, name, concurrently: false, sql: [sql] })
      return schema
    },
    raw(sql) {
      operations.push({ kind: 'raw', sql: [sql] })
      return schema
    },
    toSQL() {
      return operations.flatMap((operation) => operation.sql)
    },
    async hasTable(name) {
      const { hasTable, bindings } = catalog(dialect, name)
      return (await db.query(hasTable, bindings)).rows.length > 0
    },
    async columns(table) {
      const { columns, bindings } = catalog(dialect, table)
      const rows = (await db.query(columns, bindings)).rows
      return rows.map((row) => ({
        name: String(row.name),
        type: String(row.type).toLowerCase(),
        nullable:
          dialect.name === 'sqlite'
            ? Number(row.not_null) === 0 && Number(row.pk) === 0
            : String(row.nullable).toUpperCase() === 'YES',
      }))
    },
  }
  return schema
}
