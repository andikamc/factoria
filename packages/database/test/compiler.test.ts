import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import fc from 'fast-check'
import { isFactoriaError } from '@factoria-js/core'
import type { Dialect, QueryResult } from '../src/index.ts'
import { createQueryBuilder, createSchemaBuilder, mysqlDialect, postgresDialect, sqliteDialect } from '../src/index.ts'

/** A runner that records SQL instead of running it. */
function recorder(dialect: Dialect) {
  const calls: { sql: string; bindings: readonly unknown[] }[] = []
  const empty: QueryResult = { rows: [], rowCount: 0, insertId: undefined }
  return {
    calls,
    runner: {
      dialect,
      query: async (sql: string, bindings: readonly unknown[] = []) => {
        calls.push({ sql, bindings })
        return empty as never
      },
      stream: () => ({ async *[Symbol.asyncIterator]() {} }),
    },
  }
}

/** A SELECT using every clause, for golden SQL per dialect. */
function buildSelect(dialect: Dialect) {
  return createQueryBuilder(recorder(dialect).runner, 'orders')
    .select('orders.id', 'total')
    .join('users', 'users.id', '=', 'orders.user_id')
    .where('status', 'paid')
    .orWhere('total', '>', 100)
    .whereIn('region', ['west', 'east'])
    .whereNull('deleted_at')
    .whereBetween('created_at', [1, 2])
    .whereGroup((group) => group.where('a', 1).orWhere('b', 2))
    .whereRaw('score > ? and score < ?', [3, 4])
    .groupBy('orders.id')
    .orderBy('total', 'desc')
    .limit(10)
    .offset(20)
    .toSQL()
}

/** DDL for a posts table and a concurrent index. */
function planPosts(dialect: Dialect) {
  const { runner } = recorder(dialect)
  const schema = createSchemaBuilder(dialect, runner)
  schema.createTable('posts', (t) => {
    t.increments()
    t.string('title', 120)
    t.boolean('published').default(false)
    t.integer('user_id').references('users', 'id', 'cascade')
    t.timestamps()
  })
  schema.createIndex('posts', ['title'], { concurrently: true })
  return schema.toSQL()
}

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

describe('query compiler', () => {
  it('compiles a full SELECT for each dialect', () => {
    const pg = buildSelect(postgresDialect)
    assert.equal(
      pg.sql,
      'select "orders"."id", "total" from "orders" inner join "users" on "users"."id" = "orders"."user_id" where "status" = $1 or "total" > $2 and "region" in ($3, $4) and "deleted_at" is null and "created_at" between $5 and $6 and ("a" = $7 or "b" = $8) and (score > $9 and score < $10) group by "orders"."id" order by "total" desc limit $11 offset $12',
    )
    assert.deepEqual(pg.bindings, ['paid', 100, 'west', 'east', 1, 2, 1, 2, 3, 4, 10, 20])

    const my = buildSelect(mysqlDialect)
    assert.equal(
      my.sql,
      'select `orders`.`id`, `total` from `orders` inner join `users` on `users`.`id` = `orders`.`user_id` where `status` = ? or `total` > ? and `region` in (?, ?) and `deleted_at` is null and `created_at` between ? and ? and (`a` = ? or `b` = ?) and (score > ? and score < ?) group by `orders`.`id` order by `total` desc limit ? offset ?',
    )
    assert.equal(buildSelect(sqliteDialect).sql, pg.sql.replaceAll(/\$\d+/g, '?'))
  })

  it('compiles writes: insert with and without RETURNING, update and delete', async () => {
    const pg = recorder(postgresDialect)
    await createQueryBuilder(pg.runner, 'users').insert([{ name: 'a', age: 1 }, { name: 'b', age: 2 }])
    await createQueryBuilder(pg.runner, 'users').where('id', 3).update({ name: 'c' })
    await createQueryBuilder(pg.runner, 'users').where('id', '>', 9).delete()
    assert.deepEqual(pg.calls, [
      { sql: 'insert into "users" ("name", "age") values ($1, $2), ($3, $4) returning *', bindings: ['a', 1, 'b', 2] },
      { sql: 'update "users" set "name" = $1 where "id" = $2', bindings: ['c', 3] },
      { sql: 'delete from "users" where "id" > $1', bindings: [9] },
    ])
    const my = recorder(mysqlDialect)
    await createQueryBuilder(my.runner, 'users').insert({ name: 'a' })
    assert.deepEqual(my.calls, [{ sql: 'insert into `users` (`name`) values (?)', bindings: ['a'] }])
  })

  it('rejects unsafe input with stable codes', async () => {
    const { runner } = recorder(postgresDialect)
    const users = createQueryBuilder(runner, 'users')
    assert.throws(() => createQueryBuilder(runner, 'users; drop table x'), code('FCT_E075'))
    assert.throws(() => users.where('id', 'union' as never, 1), code('FCT_E075'))
    assert.throws(() => users.limit(-1), code('FCT_E075'))
    assert.throws(() => users.orderBy('id', 'sideways' as never), code('FCT_E075'))
    await assert.rejects(() => users.update({ name: 'x' }), code('FCT_E074'))
    await assert.rejects(() => users.delete(), code('FCT_E074'))
    await assert.rejects(() => users.paginate(0, 10), code('FCT_E075'))
    assert.throws(() => users.whereRaw('a = ? and b = ?', [1]).toSQL(), code('FCT_E075'))
  })

  it('an empty whereIn matches nothing instead of producing invalid SQL', () => {
    const { runner } = recorder(postgresDialect)
    assert.equal(createQueryBuilder(runner, 't').whereIn('id', []).toSQL().sql, 'select * from "t" where 1 = 0')
    assert.equal(createQueryBuilder(runner, 't').whereNotIn('id', []).toSQL().sql, 'select * from "t" where 1 = 1')
  })

  it('compiles schema DDL per dialect', () => {
    assert.deepEqual(planPosts(postgresDialect), [
      'create table "posts" ("id" integer generated by default as identity primary key, "title" varchar(120) not null, "published" boolean not null default false, "user_id" integer not null references "users" ("id") on delete cascade, "created_at" timestamptz(6), "updated_at" timestamptz(6))',
      'create index concurrently "posts_title_index" on "posts" ("title")',
    ])
    assert.deepEqual(planPosts(sqliteDialect)[0], 'create table "posts" ("id" integer primary key autoincrement, "title" varchar(120) not null, "published" boolean not null default 0, "user_id" integer not null references "users" ("id") on delete cascade, "created_at" timestamptz, "updated_at" timestamptz)')
    // MySQL ignores inline REFERENCES, so its foreign keys are table-level clauses.
    assert.equal(
      planPosts(mysqlDialect)[0],
      'create table `posts` (`id` int auto_increment primary key, `title` varchar(120) not null, `published` tinyint(1) not null default 0, `user_id` int not null, `created_at` timestamp(6), `updated_at` timestamp(6), foreign key (`user_id`) references `users` (`id`) on delete cascade)',
    )
    // CONCURRENTLY is a PostgreSQL feature only.
    assert.equal(planPosts(mysqlDialect)[1], 'create index `posts_title_index` on `posts` (`title`)')
  })
})

describe('identifier and value properties (fast-check)', () => {
  const dialects = [postgresDialect, mysqlDialect, sqliteDialect]

  it('any identifier either throws FCT_E075 or quotes to exactly its own parts', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), fc.constantFrom(...dialects), (input, dialect) => {
        let quoted: string
        try {
          quoted = dialect.quoteIdentifier(input)
        } catch (error) {
          assert.ok(code('FCT_E075')(error), `unexpected ${String(error)}`)
          return
        }
        const quote = dialect.name === 'mysql' ? '`' : '"'
        const parts = quoted.split('.').map((part) => (part === '*' ? '*' : part.slice(1, -1)))
        assert.equal(parts.join('.'), input)
        for (const part of quoted.split('.')) if (part !== '*') assert.ok(part.startsWith(quote) && part.endsWith(quote) && !part.slice(1, -1).includes(quote))
      }),
    )
  })

  it('bound values never appear in the SQL text', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 3, maxLength: 30 }).filter((value) => !/^[a-z_ ]*$/.test(value)), fc.constantFrom(...dialects), (value, dialect) => {
        const { runner } = recorder(dialect)
        const { sql, bindings } = createQueryBuilder(runner, 'users').where('name', value).orWhere('email', 'like', value).whereIn('role', [value]).toSQL()
        assert.ok(!sql.includes(value), `value leaked into SQL: ${sql}`)
        assert.deepEqual(bindings, [value, value, value])
      }),
    )
  })
})
