import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { createSchemaBuilder } from '@factoria-js/database'
import type { QueryResult } from '@factoria-js/database'
import { mssqlDialect } from '../src/index.ts'

function builder() {
  const calls: { sql: string; bindings: readonly unknown[] }[] = []
  const empty: QueryResult = { rows: [], rowCount: 0, insertId: undefined }
  const db = { dialect: mssqlDialect, query: async (sql: string, bindings: readonly unknown[] = []) => (calls.push({ sql, bindings }), empty as never), stream: () => ({ async *[Symbol.asyncIterator]() {} }) }
  return { calls, schema: createSchemaBuilder(mssqlDialect, db) }
}

describe('SQL Server schema DDL (ADR 0014 schema hooks)', () => {
  it('createTable: identity key, nvarchar, text, bit default, nullable, unique, inline foreign key', () => {
    const { schema } = builder()
    schema.createTable('posts', (t) => {
      t.increments()
      t.string('title', 120)
      t.text('body').nullable()
      t.boolean('active').default(true)
      t.string('slug').unique()
      t.integer('author_id').references('users', 'id', 'cascade')
    })
    assert.deepEqual(schema.toSQL(), [
      'create table [posts] ([id] int identity(1,1) primary key, [title] nvarchar(120) not null, [body] nvarchar(max), [active] bit not null default 1, [slug] nvarchar(255) not null unique, [author_id] int not null references [users] ([id]) on delete cascade)',
    ])
  })

  it('addColumn, renameColumn, dropColumn, createIndex, dropIndex, dropTableIfExists', () => {
    const { schema } = builder()
    schema
      .addColumn('posts', (t) => {
        t.string('summary', 80).nullable()
        t.boolean('pinned').default(false)
      })
      .renameColumn('posts', 'title', 'headline')
      .dropColumn('posts', 'summary')
      .createIndex('posts', ['headline'])
      .createIndex('posts', ['slug', 'active'], { unique: true, name: 'posts_slug_active' })
      .dropIndex('posts', 'posts_headline_index')
      .dropTableIfExists('posts')
    assert.deepEqual(schema.toSQL(), [
      'alter table [posts] add [summary] nvarchar(80)',
      'alter table [posts] add [pinned] bit not null default 0',
      "exec sp_rename N'[posts].[title]', N'headline', N'COLUMN'",
      "declare @fct_default sysname, @fct_sql nvarchar(max); select @fct_default = d.name from sys.default_constraints d join sys.columns c on c.object_id = d.parent_object_id and c.column_id = d.parent_column_id where d.parent_object_id = object_id(N'[posts]') and c.name = N'summary'; if @fct_default is not null begin set @fct_sql = N'alter table [posts] drop constraint ' + quotename(@fct_default); exec sp_executesql @fct_sql end; alter table [posts] drop column [summary]",
      'create index [posts_headline_index] on [posts] ([headline])',
      'create unique index [posts_slug_active] on [posts] ([slug], [active])',
      'drop index if exists [posts_headline_index] on [posts]',
      'drop table if exists [posts]',
    ])
  })

  it('catalog queries read the current schema', async () => {
    const { calls, schema } = builder()
    await schema.hasTable('posts')
    await schema.columns('posts')
    assert.deepEqual(calls, [
      { sql: 'select name from sys.tables where schema_id = schema_id() and name = @p1', bindings: ['posts'] },
      {
        sql: 'select column_name as name, data_type as type, is_nullable as nullable from information_schema.columns where table_schema = schema_name() and table_name = @p1 order by ordinal_position',
        bindings: ['posts'],
      },
    ])
  })

  it('names that are not plain identifiers are refused before they reach a literal', () => {
    const { schema } = builder()
    assert.throws(() => schema.renameColumn('posts', 'title', "x'; drop table posts --"), { code: 'FCT_E075' })
    // The new name is one column: sp_rename would store "a.b" literally, which other engines reject.
    assert.throws(() => schema.renameColumn('posts', 'title', 'posts.headline'), { code: 'FCT_E075' })
    assert.throws(() => schema.dropColumn('posts', "x'] --"), { code: 'FCT_E075' })
  })
})
