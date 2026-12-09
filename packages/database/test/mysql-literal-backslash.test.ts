import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import type { Dialect, QueryResult } from '../src/index.ts'
import { createSchemaBuilder, mysqlDialect, postgresDialect } from '../src/index.ts'

// MySQL reads a backslash inside a string literal as an escape unless NO_BACKSLASH_ESCAPES is set, so a DDL default
// or enum value containing `\` must double it. Other dialects treat `\` as an ordinary character and are unchanged.

function ddlFor(dialect: Dialect, build: (t: { string: (name: string, length?: number) => unknown; default?: never }) => void): string {
  const db = { dialect, query: async () => ({ rows: [], rowCount: 0, insertId: undefined }) as unknown as QueryResult }
  const schema = createSchemaBuilder(dialect, db as never)
  schema.createTable('t', (t) => build(t as never))
  return schema.toSQL().join('\n')
}

describe('MySQL string literals in DDL defaults and enums', () => {
  it('doubles backslashes in a column default', () => {
    const ddl = ddlFor(mysqlDialect, (t) => (t as never as { string(name: string): { default(value: string): unknown } }).string('path').default('C:\\'))
    assert.ok(ddl.includes("default 'C:\\\\'"), ddl)
  })

  it('keeps a quote that follows a backslash as a closed literal', () => {
    const ddl = ddlFor(mysqlDialect, (t) => (t as never as { string(name: string): { default(value: string): unknown } }).string('note').default("it\\'s"))
    assert.ok(ddl.includes("default 'it\\\\''s'"), ddl)
  })

  it('doubles backslashes in enum values', () => {
    const ddl = ddlFor(mysqlDialect, (t) => (t as never as { enum(name: string, options: { values: string[] }): unknown }).enum('kind', { values: ['a\\', 'b'] }))
    assert.ok(ddl.includes("enum('a\\\\', 'b')"), ddl)
  })

  it('leaves backslashes alone on PostgreSQL', () => {
    const ddl = ddlFor(postgresDialect, (t) => (t as never as { string(name: string): { default(value: string): unknown } }).string('path').default('C:\\'))
    assert.ok(ddl.includes("default 'C:\\'"), ddl)
  })
})
