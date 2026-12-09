import type { ColumnType, DbValue } from '@factoria-js/database'
import type { Column, ColumnMeta, TimestampColumn, UuidColumn } from './contracts.ts'

function make<T, O extends boolean>(meta: ColumnMeta): Column<T, O> {
  const next = <T2, O2 extends boolean>(patch: Partial<ColumnMeta>): Column<T2, O2> => make<T2, O2>({ ...meta, ...patch })
  return {
    meta,
    nullable: () => next<T | null, true>({ nullable: true }),
    unique: () => next<T, O>({ unique: true }),
    default: (value) => next<T, true>({ default: value as DbValue }),
    column: (name) => next<T, O>({ column: name }),
    references: (table, column = 'id', onDelete) => next<T, O>({ references: { table, column, ...(onDelete === undefined ? {} : { onDelete }) } }),
  }
}

function base(type: ColumnType, extra: Partial<ColumnMeta> = {}): ColumnMeta {
  return { type, nullable: false, unique: false, primary: false, ...extra }
}

/**
 * Column builders for `Model.define`. The TypeScript type of each attribute is
 * inferred from its builder; dates and times are Temporal values.
 */
export const col = {
  /** Auto-increment integer primary key. */
  increments: (): Column<number, true> => make(base('increments', { primary: true, generated: 'increments' })),
  /** Auto-increment bigint primary key; values above 2^53 are `bigint`. */
  bigIncrements: (): Column<number | bigint, true> => make(base('bigIncrements', { primary: true, generated: 'increments' })),
  integer: (): Column<number> => make(base('integer')),
  bigInteger: (): Column<number | bigint> => make(base('bigInteger')),
  /** Exact decimal, read as text so no precision is lost. */
  decimal: (precision = 8, scale = 2): Column<string | number> => make(base('decimal', { precision: [precision, scale] })),
  float: (): Column<number> => make(base('float')),
  boolean: (): Column<boolean> => make(base('boolean')),
  string: (length = 255): Column<string> => make(base('string', { length })),
  text: (): Column<string> => make(base('text')),
  /** JSON stored as text; read and written as a JSON string. */
  json: (): Column<string> => make(base('json')),
  /**
   * Text encrypted with the app key (AES-256-GCM, bound to `table.column`). The model reads and writes plain
   * strings; the database holds ciphertext. `deterministic: true` adds a `<column>_bidx` blind index that makes
   * `where(col, value)` and `whereIn(col, values)` work; the `<column>_bidx` column must exist in the schema.
   */
  encrypted: (options: { readonly deterministic?: boolean } = {}): Column<string> => make(base('text', { encrypted: { deterministic: options.deterministic === true } })),
  binary: (): Column<Uint8Array> => make(base('binary')),
  date: (): Column<Temporal.PlainDate> => make(base('date')),
  datetime: (): Column<Temporal.PlainDateTime> => make(base('datetime')),
  uuid: (): UuidColumn => {
    const column = make<string, false>(base('uuid'))
    return { ...column, primary: () => make<string, true>(base('uuid', { primary: true, generated: 'uuidv7' })) }
  },
  timestamp: (): TimestampColumn => {
    const column = make<Temporal.Instant, false>(base('timestamptz'))
    return {
      ...column,
      autoCreate: () => make<Temporal.Instant, true>(base('timestamptz', { generated: 'createdAt' })),
      autoUpdate: () => make<Temporal.Instant, true>(base('timestamptz', { generated: 'updatedAt' })),
    }
  },
}

/** `User` → `user`, `BlogPost` → `blogPost`. */
export function camelCase(name: string): string {
  return name.length === 0 ? name : name[0]!.toLowerCase() + name.slice(1)
}
