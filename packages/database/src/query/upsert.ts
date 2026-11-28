/**
 * Engine-specific INSERT … ON CONFLICT / ON DUPLICATE KEY statements. Pure: SQL and bindings only.
 * Only engines whose syntax is known get SQL; any other dialect throws instead of guessing.
 */
import { FactoriaError } from '@factoria-js/core'
import type { CompiledQuery, DbValue, Dialect } from '../contracts.ts'

/** Dialects with `insert … on conflict`: PostgreSQL, SQLite and libSQL (SQLite's fork). */
const ON_CONFLICT: ReadonlySet<string> = new Set(['postgres', 'sqlite', 'libsql'])

/** True for dialects whose upsert uses `insert … on conflict` (PostgreSQL, SQLite, libSQL), not MySQL's form. */
export function hasOnConflict(dialect: Dialect): boolean {
  return ON_CONFLICT.has(dialect.name)
}

function unsupported(dialect: Dialect): FactoriaError {
  return new FactoriaError('FCT_E075', `upsert() has no SQL for the "${dialect.name}" dialect; it supports postgres, sqlite, libsql and mysql (MySQL and MariaDB). Use firstOrCreate()/updateOrCreate(), which work on every engine.`, {
    meta: { dialect: dialect.name },
  })
}

/** Throws FCT_E075 unless `upsert()` can compile for `dialect`. */
export function assertUpsertDialect(dialect: Dialect): void {
  if (!ON_CONFLICT.has(dialect.name) && dialect.name !== 'mysql') throw unsupported(dialect)
}

function values(dialect: Dialect, rows: readonly (readonly DbValue[])[]): { readonly tuples: string; readonly bindings: DbValue[] } {
  const bindings: DbValue[] = []
  const tuples = rows.map((row) => `(${row.map((value) => {
    bindings.push(value)
    return dialect.placeholder(bindings.length - 1)
  }).join(', ')})`)
  return { tuples: tuples.join(', '), bindings }
}

/**
 * One multi-row upsert. `uniqueBy` and `update` are column names (unquoted).
 * - PostgreSQL / SQLite: `insert … on conflict (u) do update set c = excluded.c` (`do nothing` when `update` is empty).
 * - MySQL / MariaDB: `insert … on duplicate key update c = if(u <=> values(u), values(c), c)`. MySQL has no conflict
 *   target, so the guard leaves a row alone when it collided on another unique key (it never overwrites a different row).
 */
export function compileUpsert(dialect: Dialect, table: string, columns: readonly string[], rows: readonly (readonly DbValue[])[], uniqueBy: readonly string[], update: readonly string[]): CompiledQuery {
  const q = (name: string): string => dialect.quoteIdentifier(name)
  const { tuples, bindings } = values(dialect, rows)
  const insert = `insert into ${q(table)} (${columns.map(q).join(', ')}) values ${tuples}`
  if (ON_CONFLICT.has(dialect.name)) {
    const target = uniqueBy.map(q).join(', ')
    if (update.length === 0) return { sql: `${insert} on conflict (${target}) do nothing`, bindings }
    return { sql: `${insert} on conflict (${target}) do update set ${update.map((column) => `${q(column)} = excluded.${q(column)}`).join(', ')}`, bindings }
  }
  if (dialect.name === 'mysql') {
    if (update.length === 0) return { sql: `${insert} on duplicate key update ${q(uniqueBy[0]!)} = ${q(uniqueBy[0]!)}`, bindings }
    const same = uniqueBy.map((column) => `${q(column)} <=> values(${q(column)})`).join(' and ')
    return { sql: `${insert} on duplicate key update ${update.map((column) => `${q(column)} = if(${same}, values(${q(column)}), ${q(column)})`).join(', ')}`, bindings }
  }
  throw unsupported(dialect)
}

/**
 * INSERT that skips rows colliding with any unique key. MySQL gets `on duplicate key update c = c` rather than
 * `insert ignore`, which would also hide data errors such as truncation.
 */
export function compileInsertOrIgnore(dialect: Dialect, table: string, columns: readonly string[], rows: readonly (readonly DbValue[])[]): CompiledQuery {
  const q = (name: string): string => dialect.quoteIdentifier(name)
  const { tuples, bindings } = values(dialect, rows)
  const insert = `insert into ${q(table)} (${columns.map(q).join(', ')}) values ${tuples}`
  if (ON_CONFLICT.has(dialect.name)) return { sql: `${insert} on conflict do nothing`, bindings }
  if (dialect.name === 'mysql') return { sql: `${insert} on duplicate key update ${q(columns[0]!)} = ${q(columns[0]!)}`, bindings }
  throw unsupported(dialect)
}

/**
 * PostgreSQL / SQLite: an INSERT that skips the row on any unique conflict instead of failing, so a
 * concurrent `firstOrCreate()` neither raises an error nor aborts the caller's transaction.
 */
export function compileInsertIfAbsent(dialect: Dialect, table: string, columns: readonly string[], row: readonly DbValue[]): CompiledQuery {
  if (!ON_CONFLICT.has(dialect.name)) throw unsupported(dialect)
  const q = (name: string): string => dialect.quoteIdentifier(name)
  const { tuples, bindings } = values(dialect, [row])
  const sql = `insert into ${q(table)} (${columns.map(q).join(', ')}) values ${tuples} on conflict do nothing${dialect.supportsReturning ? ' returning *' : ''}`
  return { sql, bindings }
}
