# @factoria-js/database

- **Version**: `1.3.0`
- **Directory**: `packages/database`
- **Description**: Factoria database: connection manager, query builder, schema builder, migrations, seeders; PostgreSQL, MySQL (and MariaDB) and SQLite drivers

## README

# @factoria-js/database

Connections, a query builder, transactions, a schema builder, and migrations for Factoria ([design §8](https://github.com/andikamc/factoria/blob/main/docs/design/08-database.md) to).

| Engine | Factory | Client library | Notes |
|---|---|---|---|
| **SQLite** (default) | `sqlite({ file })` | built-in `node:sqlite` | No server needed. `:memory:` for tests, WAL for files |
| MySQL (and MariaDB) | `mysql({ url })` | `mysql2` (ships with the package) | One name for both servers ([ADR 0012](https://github.com/andikamc/factoria/blob/main/docs/adr/0012-one-name-for-mysql-and-mariadb.md)); conformance on MySQL 8.4 and MariaDB 11.4. No RETURNING, so inserts report `insertId` |
| PostgreSQL | `postgres({ url })` | `pg` (install in the app) | `lock_timeout` for migrations, `CONCURRENTLY` indexes |

SQLite is the default engine ([ADR 0011](https://github.com/andikamc/factoria/blob/main/docs/adr/0011-sqlite-default-engine.md)). It needs no server, no container and no client library. MySQL (also for MariaDB servers) and PostgreSQL are full alternatives. Each runs the same 48-case conformance suite on a real engine in CI. A driver is imported the first time its connection runs a query, so an app that only uses SQLite never loads `pg` or `mysql2` **(tested)**.

## 1. Configure connections

To pick the engine at deploy time, use `databaseFromEnv()`. It chooses in this order:

1. `DB_CONNECTION`: `sqlite`, `mysql` (MySQL or MariaDB) or `postgres`.
2. The scheme of `DATABASE_URL` (`mysql://`, `postgres://`), so a configured URL is never ignored.
3. SQLite, the default.

Server engines read `DATABASE_URL` or `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME`, `DB_PASSWORD`, and optional `DB_POOL_MAX` (integer ≥ 1). For SQLite, `DB_DATABASE` is the file, `storage/app.db` by default, and `DB_POOL_MAX` is ignored. An unknown engine fails with `FCT_E070`.

`databaseEnv()` declares the same variables as `Env` rules, so an app that validates its environment with `defineEnv()` gets them checked too. Spread it into the app's own definition: `defineEnv({ ...databaseEnv(), APP_NAME: Env.string() })`. `DB_PORT` must be a whole number from 1 to 65535, `DB_POOL_MAX` a whole number ≥ 1, and `DATABASE_URL` and `DB_PASSWORD` are secret. `databaseEnv({ prefix })` names the variables as `databaseFromEnv({ prefix })` reads them.

For a connection spec that arrives in a request, `connectionSpecSchema` is a Standard Schema. It accepts `host`, `port`, `database`, `user`, `password`, `ssl` (a boolean) and `engine`, drops unknown keys, and refuses a bad host or port with an issue that names the field. The issue never contains the password.

A second connection can read its own variables with `databaseFromEnv(env, { prefix })`. The prefix replaces `DB_` and `DATABASE_`, so `prefix: 'ARCHIVE_'` reads `ARCHIVE_CONNECTION`, `ARCHIVE_URL`, `ARCHIVE_HOST`, `ARCHIVE_PORT`, `ARCHIVE_DATABASE`, `ARCHIVE_USERNAME`, `ARCHIVE_PASSWORD` and `ARCHIVE_POOL_MAX`. An empty variable counts as unset. `pool` (`{ max }`) overrides `${prefix}POOL_MAX` for MySQL and PostgreSQL and is ignored for SQLite. `json` (`'text'` or `'object'`) is passed to every engine; the JSON paragraph in section 5 ("Dates and times") says what it changes.

<!-- no-test -->
```ts
import { databaseFromEnv } from '@factoria-js/database'

const archive = databaseFromEnv(process.env, { prefix: 'ARCHIVE_', pool: { max: 4 } })
```

<!-- no-test -->
```ts
// config/database.ts — the engine follows the environment
import { databaseFromEnv, defineDatabaseConfig, mysql } from '@factoria-js/database'

export default defineDatabaseConfig({
  default: 'main',
  connections: {
    main: databaseFromEnv(), // SQLite unless DB_CONNECTION or DATABASE_URL says otherwise
    shop: mysql({ url: process.env.SHOP_DATABASE_URL! }), // a MySQL or MariaDB server
  },
})
```

```sh
# nothing set                                        → SQLite at storage/app.db (default)
DB_CONNECTION=sqlite   DB_DATABASE=storage/app.db
DB_CONNECTION=mysql    DATABASE_URL=mysql://app:secret@db:3306/app     # MySQL or MariaDB server
DATABASE_URL=postgres://app:secret@db:5432/app       # the scheme picks PostgreSQL
```

### Decimal and numeric values

By default `mysql()` returns DECIMAL columns and `SUM()` / `AVG()` results as strings, and `postgres()` returns `numeric` the same way, so every digit is kept. Opt in to numbers only when the values stay small:

<!-- no-test -->
```ts
import { mysql, postgres } from '@factoria-js/database'

mysql({ url: process.env.DB_URL!, decimal: 'number' })
postgres({ url: process.env.DB_URL!, numeric: 'number' })
```

JavaScript numbers hold 15 significant digits exactly. Above that, `'number'` silently rounds, so use it only when every value has at most 15 significant digits. Money totals usually need the default string form.

### Read replicas

A connection can list read replicas with `replicas`. Each replica is a connection config of the same dialect as the primary (otherwise the manager throws `FCT_E070`). Plain reads go to the replicas in round-robin order; writes, transactions, locking reads and streams stay on the primary.

<!-- no-test -->
```ts
import { defineDatabaseConfig, mysql } from '@factoria-js/database'

export default defineDatabaseConfig({
  default: 'main',
  connections: {
    main: { ...mysql({ url: process.env.DB_URL! }), replicas: [mysql({ url: process.env.DB_REPLICA_1_URL! }), mysql({ url: process.env.DB_REPLICA_2_URL! })] },
  },
})
```

- **Sticky after a write.** Once a request writes, its later reads use the primary, so it reads its own writes despite replication lag. A new request starts on a replica again.
- **Connection failover.** A replica that cannot connect is skipped with a warning, and the next replica is tried. When every replica fails, the read goes to the primary, also with a warning. Only connection failures move on: a query error is returned as it is.
- **Migrations** always use the primary, because the migrator writes.

### JSON-safe query values

Values that JSON cannot carry (`bigint`, `Temporal` dates and instants, and bytes) need converting before a response. `jsonValue(value)` converts one value: a `bigint` and a `Temporal` value become text, and bytes become base64. `jsonRow(row)` applies it to every value of a row and keeps the keys.

<!-- no-test -->
```ts
import { jsonRow } from '@factoria-js/database'

const rows = fetchedRows.map(jsonRow) // rows as the driver returned them
```

### Session settings, MySQL time zone and driver options

Both `postgres({ session })` and `mysql({ session })` apply session-level variables (`Readonly<Record<string, string | number | boolean>>`) on every new pooled connection (`SET name = literal` on PostgreSQL; `SET SESSION name = ?` on MySQL/MariaDB). Setting names are validated as identifiers (`FCT_E075` otherwise).

<!-- no-test -->
```ts
import { mysql, postgres } from '@factoria-js/database'

postgres({ url: process.env.PG_URL!, session: { statement_timeout: '5s', application_name: 'reports' } })
mysql({ url: process.env.MY_URL!, session: { wait_timeout: 120, sql_mode: 'STRICT_ALL_TABLES' } })
```

`mysql()` runs every session in UTC by default (`SET time_zone = '+00:00'`), so stored TIMESTAMP values are unambiguous. An app that works on an existing database whose queries rely on local time (`NOW()`, `CURDATE()`, TIMESTAMP columns shown in local time, daily reports cut at local midnight) chooses the zone instead:

<!-- no-test -->
```ts
import { mysql } from '@factoria-js/database'

mysql({ url: process.env.REPORTS_URL!, timezone: '+07:00' })      // every session in UTC+7 (WIB)
mysql({ url: process.env.REPORTS_URL!, timezone: 'Asia/Jakarta' }) // a zone name: the server needs its time-zone tables loaded
mysql({ url: process.env.REPORTS_URL!, timezone: 'server' })       // send nothing: keep the server's own time_zone
mysql({ url: process.env.REPORTS_URL!, driverOptions: { charset: 'utf8mb4_unicode_ci', connectAttributes: { program_name: 'reports' } } })
```

- Whatever the zone, the app reads and writes TIMESTAMP columns as `Temporal.Instant`: the driver converts in the zone the session really uses. DATETIME and DATE stay zone-less (`PlainDateTime`, `PlainDate`).
- A zero or invalid date that Temporal cannot represent (`0000-00-00`, `2026-11-00`) comes back as its text, as `mysql2` `dateStrings` would return it, instead of failing the query.
- With `'server'`, the driver asks the server which zone the session has. When it is `SYSTEM` and the system zone is an abbreviation Temporal cannot convert (for example `WIB`), connecting fails with `FCT_E070` instead of converting by a wrong offset; use the offset (`'+07:00'`) then.
- `driverOptions` are passed to `mysql2` as they are. The options the driver needs to convert values (`dateStrings`, `supportBigNumbers`, `bigNumberStrings`, `jsonStrings`, `timezone`, `multipleStatements`) and the connection target are refused with `FCT_E070`.
- **`caching_sha2_password` without TLS.** `mysql2` 3.26 no longer fetches the server's RSA public key over a connection without TLS. A MySQL 8 account that uses `caching_sha2_password` (the default there) then needs either TLS (`ssl`) or an explicit choice: `driverOptions: { allowPublicKeyRetrieval: true }` (the driver then asks the server for its key), or `driverOptions: { serverPublicKey: '<PEM>' }` (pin the key yourself). Prefer TLS; the key retrieval option trusts whatever the server sends.

The tested examples below use in-memory SQLite, so they run without a database server:

<!-- file: config/database.ts -->
```ts
import { defineDatabaseConfig, sqlite } from '@factoria-js/database'

export default defineDatabaseConfig({
  default: 'main',
  connections: {
    main: sqlite({ file: ':memory:' }),
    reports: sqlite({ file: ':memory:' }),
  },
})
```

Register the plugin in `factoria.config.ts` with `database(config)`. It binds `'db'` in the container. At shutdown the container closes every opened connection, after every plugin's `shutdown()` has run.

## 2. Query

<!-- file: queries.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDatabaseManager } from '@factoria-js/database'
import config from './config/database.ts'

test('query builder', async () => {
  const db = createDatabaseManager(config)
  await db.rawQuery('create table orders (id integer primary key, status text, total integer)')
  await db.from('orders').insert([
    { id: 1, status: 'paid', total: 120 },
    { id: 2, status: 'open', total: 80 },
    { id: 3, status: 'paid', total: 45 },
  ])

  const paid = await db.from('orders').select('id', 'total').where('status', 'paid').orderBy('total', 'desc').get()
  assert.deepEqual(paid.map((row) => row.id), [1, 3])

  const page = await db.from('orders').orderBy('id').paginate(1, 2)
  assert.equal(page.total, 3)

  // Keyset pagination: stable when rows are inserted between pages. End with a unique column.
  const first = await db.from('orders').orderBy('total').orderBy('id').cursorPaginate(2)
  const second = await db.from('orders').orderBy('total').orderBy('id').cursorPaginate(2, first.next)
  assert.deepEqual([...first.data, ...second.data].map((row) => row.id), [3, 2, 1])

  // The other connection is a separate database.
  await db.connection('reports').rawQuery('create table runs (id integer)')
  assert.equal(await db.connection('reports').from('runs').count(), 0)
  await db.close()
})
```

Identifiers are always quoted, and they must be plain names (`users`, `users.id`, `*`). Anything else fails with `FCT_E075`. Values are always bound, never interpolated. `update()` and `delete()` without a `where()` fail with `FCT_E074`.

- `upsert(rows, { uniqueBy, update?, chunkSize? })` writes rows in chunks of 500 (or `chunkSize`) with `on conflict` (PostgreSQL, SQLite) or `on duplicate key update` (MySQL, MariaDB). `update` defaults to every column not in `uniqueBy`; `update: []` does nothing on conflict. It resolves the affected row count, and 0 for no rows.
- `insertOrIgnore(rows)` skips rows that collide with a unique key. On MySQL it uses `on duplicate key update <first column> = <first column>` rather than `insert ignore`, so data errors still fail.

These SQL compilers sit behind `upsert()` and `insertOrIgnore()`, and `@factoria-js/orm`'s `Model.upsert` uses the same code. They are pure: they return SQL and bindings without running anything. `compileUpsert(dialect, table, columns, rows, uniqueBy, update)` returns `{ sql, bindings }` for one batch. `compileInsertIfAbsent(dialect, table, columns, row)` returns `{ sql, bindings }` with `on conflict do nothing` (plus `returning *` where the dialect supports it); the ORM's `firstOrCreate()` uses it. `assertUpsertDialect(dialect)` returns nothing and `hasOnConflict(dialect)` returns a boolean, true for PostgreSQL, SQLite and libSQL. Any dialect without upsert SQL makes the compilers and `assertUpsertDialect` throw `FCT_E075`; MySQL and MariaDB are supported by the upsert path.
- `chunkById(size, { column?, after? })` iterates batches in ascending key order (default `id`), keeping the `where()` and join clauses. It refuses `orderBy()`, `limit()` and `offset()` with `FCT_E075`.
- `min(column)`, `max(column)` and `sum(column)` respect `where()` and joins, and resolve `null` for no rows. They refuse `groupBy()` with `FCT_E075`.
- `join(table, [[left, operator, right], …])` and `leftJoin` AND several conditions together. An empty list fails with `FCT_E075`.

`stream()` yields rows one at a time and never holds the connection while your loop is busy:

- **SQLite file database:** each stream reads through its own read-only connection (a WAL reader). Other queries and writes run while it is open, and the stream keeps the snapshot it started with.
- **SQLite `:memory:` and streams inside a transaction:** there is only one connection, so the stream reads 256 rows at a time and lets other queries run between batches. A write that lands between two batches may be seen by the rest of the stream.
- **Idle streams:** a SQLite stream not read for `streamIdleMs` (default 30 000) is closed and releases everything. Its next read fails with `FCT_E071`. This covers an iterator dropped without `break` or `return()`.

### Reading row values with rowOf

`rowOf(row)` gives typed readers for one result row, so a column of an unexpected type fails at the read. `string`, `number`, `bool` and `instant` (a `Temporal.Instant`, the type the drivers return for TIMESTAMP columns) each refuse a value they cannot convert with `FCT_E075`, and the error names the column, never the value. The `optional` readers return `null` for `null` or a missing column.

<!-- file: rows.ts -->
```ts
import { rowOf } from '@factoria-js/database'

const row = rowOf({ id: 7, total: '12.5', paid: 1, shipped_at: null })
const id = row.number('id') // 7
const total = row.number('total') // 12.5
const paid = row.bool('paid') // true
const shipped = row.optional.instant('shipped_at') // null
```

### Client-supplied SQL

Report tools sometimes let a user run their own query. `singleStatement`, `countSql` and `hasTrailingLimit` check that text for the engine it runs on. They are not an injection filter: the SQL belongs to the client by design and must run with that client's own credentials, never the application's.

<!-- file: client-sql.ts -->
```ts
import { mysqlDialect, countSql, hasTrailingLimit, singleStatement } from '@factoria-js/database'

const statement = singleStatement('select id, total from orders where status = \'paid\' limit 50;', mysqlDialect)
const counted = countSql(statement, mysqlDialect)
const paged = hasTrailingLimit(statement, mysqlDialect)
console.log(counted, paged)
```

- `singleStatement(sql, dialect)` trims the text and removes trailing `;`. It throws `FCT_E141` for an empty query (also one with only comments), for more than one statement, and for an unterminated string, quoted identifier or block comment.
- `countSql(statement, dialect)` wraps the statement in `select count(*) … from (…) <alias>`, using the dialect's derived-table alias.
- `hasTrailingLimit(statement, dialect)` is true when the statement already ends in `LIMIT n`, `LIMIT n OFFSET m` or MySQL `LIMIT m, n`. Comments and string literals are ignored.
- `substituteSqlTokens(sql, tokens, { dialect? })` replaces declared `[TOKEN]` placeholders outside comments, string literals, and quoted identifiers. Every declared value must match `/^[A-Za-z0-9_]+$/` (`FCT_E141` otherwise); unknown bracket tokens are left untouched.

#### Paging client SQL with pageClientSql

`pageClientSql(db, sql, options)` pages, searches and filters a client's statement. It returns `{ total, filtered, rows }`: `total` counts the bare statement, `filtered` counts it with the search and filters (reusing `total` in one count query when there are no conditions), and `rows` is one page.

<!-- no-test -->
```ts
import { pageClientSql } from '@factoria-js/database'

const page = await pageClientSql(db, 'select id, name, city from people order by id desc', {
  search: { value: '50%', columns: ['name', 'city'] },
  columnSearch: { city: 'jak' },
  filters: { 'people.active': 1 },
  order: [{ column: 'id', dir: 'desc' }],
  offset: 0,
  limit: 20,
})
```

- Names in `search.columns`, `columnSearch`, `filters` and `order` accept `column` or `table.column` (stripping the `table.` prefix when both parts match `^[A-Za-z_][A-Za-z0-9_]{0,63}$`); anything else throws `FCT_E141`. They are quoted for the dialect.
- Values are always bound. `search` is a `like` match on `%value%`, with `%`, `_` and `!` escaped and OR'ed across its columns. `columnSearch` ANDs per-column case-insensitive contains matches (`lower(cast(col as <text>)) like lower(?) escape '!'`, ignoring empty strings). `filters` are AND'ed equalities; a `null` filter becomes `is null`.
- When there are no search/filter conditions and no outer `order`, the client statement is paged directly (with a newline before the paging clause) so its own `ORDER BY` is not dropped inside a derived table.
- A statement that already ends in `LIMIT` throws `FCT_E141`: paging adds its own. `offset` is an integer ≥ 0 and `limit` an integer from 1 to 10 000.

#### Copying and reconciling ranges with copyRange

`copyRange({ source, target, table, key, from, to, … })` copies the rows with `from <= key <= to` from one database to another, in key order, in batches of `batchSize` (default 1000), upserting on `uniqueBy` (default `[key]`). It is safe to run again.

<!-- no-test -->
```ts
import { compareRanges, copyRange, deleteCopied, missingKeys } from '@factoria-js/database'

const plan = await copyRange({ source: db, target: archive, table: 'orders', key: 'id', from: 1, to: 5000 })
const result = await copyRange({
  source: db,
  target: archive,
  table: 'orders',
  targetTable: 'archived_orders',
  key: 'id',
  from: 1,
  to: 5000,
  where: { status: 'closed' },
  columns: { id: 'id', total: 'amount' },
  defaults: { archived: 1 },
  dryRun: false,
})
const check = await compareRanges({ source: db, target: archive, sourceTable: 'orders', targetTable: 'archived_orders', key: 'id', from: 1, to: 5000 })
const missing = await missingKeys({ source: db, target: archive, sourceTable: 'orders', targetTable: 'archived_orders', column: 'id', limit: 100 })
const pruned = await deleteCopied({ source: db, target: archive, table: 'orders', targetTable: 'archived_orders', key: 'id', from: 1, to: 5000, dryRun: false })
console.log(plan.planned, result.matched, check.matched, missing.length, pruned.deleted)
```

- `dryRun` defaults to `true`: nothing is written and `copied` is 0. Pass `dryRun: false` to copy.
- `columns` lists the shared columns to copy or maps `{ [targetColumn]: sourceColumn }`; by default every column of the first source row in the range is copied. Optional `mapRow`, `defaults`, `where`, `targetTable`, and `uniqueBy` customise mapping, source filtering, and upsert conflict keys.
- `compareRanges` returns `{ source, target, matched }` without writing. `missingKeys` returns distinct source values absent in the target using batched bound `IN` lookups. `deleteCopied` deletes from `source` only keys confirmed present in `target` (default `dryRun: true`) and reports `{ checked, deleted, kept }`.
- Table, key and column names follow the same identifier rule as `pageClientSql`; a bad name throws `FCT_E141`.

Comment and string rules follow `dialect.name`. On `mysql` (MySQL and MariaDB) they are MySQL's: backslash escapes, `#` comments and backtick identifiers. On every other engine they are standard SQL: `#` is never a comment, backticks are ordinary characters, and a backslash escapes nothing, except inside a PostgreSQL `E'…'` string, where it escapes as PostgreSQL does. A PostgreSQL dollar-quoted string (`$$…$$`, `$tag$…$tag$`) is refused. `$1` parameters and a `$` inside a name are allowed.

### Row locks

`forUpdate()` and `forShare()` lock the selected rows until the transaction ends. Pass `{ skipLocked: true }` or `{ noWait: true }` (not both). A `noWait` lock that is already held throws `FCT_E165`. SQLite has one writer, so its lock is a no-op; MSSQL and Oracle are not supported.

<!-- file: row-locks.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDatabaseManager } from '@factoria-js/database'
import config from './config/database.ts'

test('row locks', async () => {
  const db = createDatabaseManager(config)
  await db.rawQuery('create table jobs (id integer primary key, state text)')
  await db.rawQuery("insert into jobs (id, state) values (1, 'queued')")
  await db.transaction(async (trx) => {
    const job = await trx.from('jobs').where('state', 'queued').orderBy('id').forUpdate({ skipLocked: true }).first()
    assert.equal(job?.id, 1)
  })
  await db.close()
})
```

### pgvector and native enums (PostgreSQL)

`vector(n)` and `enum` columns need PostgreSQL. Create the enum type first with `createEnum()`; `addEnumValue()` and `dropEnum()` manage it. `orderByVectorDistance()` and `whereVectorDistance()` use the pgvector extension, and the vector is always a bound parameter.

<!-- no-test -->
```ts
import { createDatabaseManager } from '@factoria-js/database'
import config from './config/database.ts'

const db = createDatabaseManager(config)
db.schema.createEnum('post_state', ['draft', 'live'])
db.schema.createTable('posts', (table) => {
  table.enum('state', { enumType: 'post_state' })
  table.vector('embedding', 3)
})
const nearest = await db.from('posts').orderByVectorDistance('embedding', [0.1, 0.2, 0.3]).limit(5).get()
```

## 3. Transactions

<!-- file: transactions.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDatabaseManager } from '@factoria-js/database'
import config from './config/database.ts'

test('transactions', async () => {
  const db = createDatabaseManager(config)
  await db.rawQuery('create table ledger (id integer primary key, amount integer)')

  {
    await using trx = await db.transaction()
    await trx.from('ledger').insert({ id: 1, amount: 10 })
    // Leaving the scope without commit() rolls back.
  }
  assert.equal(await db.from('ledger').count(), 0)

  await db.transaction(async (trx) => {
    await trx.from('ledger').insert({ id: 2, amount: 20 })
    // A nested transaction is a savepoint; its failure rolls back only its own work.
    await trx.transaction(async (inner) => inner.from('ledger').insert({ id: 3, amount: 30 })).catch(() => undefined)
  })
  assert.equal(await db.from('ledger').count(), 2)
  await db.close()
})
```

When the callback throws, the transaction rolls back and the **original** error is rethrown. If the rollback also fails, its error is attached as `cause`. After `commit()` or `rollback()`, any further use fails with `FCT_E076`.

## 4. Migrations

<!-- file: migrations.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDatabaseManager, createMigrator, defineMigration } from '@factoria-js/database'
import config from './config/database.ts'

const createPosts = defineMigration({
  up({ schema }) {
    schema.createTable('posts', (t) => {
      t.increments()
      t.string('title', 120)
      t.date('published_on').nullable()
      t.timestamps()
    })
  },
  down({ schema }) {
    schema.dropTable('posts')
  },
})

test('migrate and roll back', async () => {
  const db = createDatabaseManager(config)
  const migrator = createMigrator({ database: db, migrations: { '0001_create_posts': createPosts } })

  const dry = await migrator.migrate({ dryRun: true })
  assert.match(dry.sql[0]?.statements[0] ?? '', /^create table "posts"/)

  await migrator.migrate()
  await db.from('posts').insert({ title: 'Hello', published_on: Temporal.PlainDate.from('2026-11-04') })
  const post = await db.from('posts').firstOrFail()
  assert.ok(post.published_on instanceof Temporal.PlainDate)

  await migrator.rollback()
  assert.equal(await db.schema.hasTable('posts'), false)
  await db.close()
})
```

`migrations` can also be a directory path. Every `.ts` or `.js` file in it must default-export a `defineMigration()`, and the files run in name order.

For release-job entry points, `runMigrations(app, { connection?, migrations?, dryRun? })` runs the app's configured pending migrations through the migrator without `--force` or `process.exit`, and resolves to the number of applied migrations. When neither `migrations` nor the plugin's `migrations` is set and `database/migrations` has no migration files, it uses `dist/database/migrations` instead, so a compiled Docker image works without a custom migrator. An explicit `migrations` option or plugin setting is never redirected.

<!-- no-test -->
```ts
import { runMigrations } from '@factoria-js/database'

const applied = await runMigrations(app)
```

**Migrations change the schema; seeders write rows.** A migration creates, alters and drops tables, columns and indexes; it does not insert data, not even rows the app needs to start (roles, permissions, settings, lookup values). Those go in a seeder:

- A row inserted by a migration runs once per database and never again. When the list changes (a new permission), the migration cannot be edited after it has run, so the change needs another data migration, and `migrate:rollback` deletes the data along with the schema.
- A seeder runs whenever `fct db:seed` runs. Written with `firstOrCreate` / `updateOrCreate` (see `@factoria-js/orm`), it is safe to run again, so it can always bring a database up to the current list. Run it in every environment that needs the rows, production included (`--force`).

<!-- file: database/seeders/01_roles.ts -->
```ts
import { defineSeeder } from '@factoria-js/database'

// Rows the app needs to work. Rerunnable: an existing row is left as it is.
export default defineSeeder({
  async run(db) {
    for (const name of ['admin', 'user']) {
      const existing = await db.from('roles').where('name', name).first()
      if (existing === undefined) await db.from('roles').insert({ name })
    }
  },
})
```

Files in `database/seeders` default-export a `defineSeeder()` and run in name order (`01_…`, `02_…`); `fct db:seed --class 01_roles` runs one. In tests, call the seeder after the migrations: `await (await import('../database/seeders/01_roles.ts')).default.run(db)`.

A batch of migrations is checked before anything runs:

| Rule | Engines | Safe alternative |
|---|---|---|
| Index on an existing table without `concurrently` | PostgreSQL | `createIndex(table, cols, { concurrently: true })` in a migration with `transaction: false` |
| `drop column` | PostgreSQL, MySQL | Stop reading the column in one deploy, then drop it in a later one |
| `rename column` | PostgreSQL, MySQL | Add the new column, copy the data, switch reads, then drop the old one |

A violation fails with `FCT_E072` and nothing runs. Call `safetyAssured(reason)` inside the migration after reviewing it. On PostgreSQL every migration starts with `SET lock_timeout = '5s'`. On engines with transactional DDL (PostgreSQL, SQLite), a failed migration leaves nothing behind.

## 5. Dates and times

| Column | PostgreSQL | MySQL | SQLite | Read as |
|---|---|---|---|---|
| `date()` | `date` | `date` | `date` (ISO text) | `Temporal.PlainDate` |
| `datetime()` | `timestamp(6)` | `datetime(6)` | `datetime` (ISO text) | `Temporal.PlainDateTime` |
| `timestamptz()` | `timestamptz(6)` | `timestamp(6)` (UTC) | `timestamptz` (ISO text) | `Temporal.Instant` |

Microseconds survive the round trip on every engine **(tested)**. MySQL `TIMESTAMP` ends at 2038-01-19. For later instants use `datetime()` and store UTC. Integers above 2^53 come back as `bigint`. JSON comes back as text by default, so call `JSON.parse` on it. Pass `json: 'object'` to `mysql()`, `postgres()` or `sqlite()` to get the parsed value instead. Text that is not valid JSON stays text, so the query never fails on stored data. A JSON column's value is then a `JsonValue`, not a `DbValue`; read it with `rowOf(row).json('column')` (or `.optional.json`), which parses the text too and throws `FCT_E075` on invalid JSON text.

<!-- no-test -->
```ts
import { createDatabaseManager, defineDatabaseConfig, mysql, rowOf } from '@factoria-js/database'

const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: mysql({ url: process.env.DB_URL!, json: 'object' }) } }))
const row = (await db.rawQuery('select settings from users where id = ?', [1])).rows[0]!
const settings = rowOf(row).json('settings')
```

## 6. Conformance

`tempSqliteDatabase()` gives a test a fresh SQLite database in its own temporary directory. `db` queries it, and `file` lets a second connection (for example a connection registry) open the same database. `close()`, or `await using`, closes the connection and removes the directory.

<!-- file: temp-db.test.ts -->
```ts
import { strict as assert } from 'node:assert'
import { it } from 'node:test'
import { tempSqliteDatabase } from '@factoria-js/database/conformance'

it('queries a fresh temporary database', async () => {
  await using temp = await tempSqliteDatabase({ prefix: 'orders-' })
  await temp.db.rawQuery('create table orders (id integer primary key)')
  await temp.db.rawQuery('insert into orders (id) values (?)', [1])
  assert.equal((await temp.db.rawQuery<{ n: number }>('select count(*) as n from orders')).rows[0]?.n, 1)
})
```

`@factoria-js/database/conformance` runs 48 cases over connections, the query builder, pagination, transactions, types, constraints, migrations, streaming, and cancellation. The engines are real: SQLite in memory, `mysql` against MySQL 8.4 and MariaDB 11.4 servers, and PostgreSQL 17, in containers started with the docker CLI ([ADR 0009](https://github.com/andikamc/factoria/blob/main/docs/adr/0009-database-engines-through-docker-cli.md)). Without Docker the engine suites are skipped. With `FCT_REQUIRE_DOCKER=1` they fail instead.

<!-- no-test -->
```ts
import { runDatabaseConformance } from '@factoria-js/database/conformance'
import { myDriverConfig } from './my-driver.ts'

runDatabaseConformance({ name: 'my-engine', connection: () => myDriverConfig({ url: process.env.DATABASE_URL! }) })
```

## 7. Connection exhaustion and outages

### Connect retry

When a MySQL/MariaDB server refuses a new connection for lack of slots (`ER_CON_COUNT_ERROR` 1040, `ER_TOO_MANY_USER_CONNECTIONS` 1203, `ER_USER_LIMIT_REACHED` 1226), PostgreSQL answers `53300 too_many_connections`, or the connect times out, the driver retries the connection with jittered backoff instead of failing the request. Only acquiring the connection is retried, never a query that may have run. When the retries run out, the request fails with `FCT_E122` (503), with the last engine error as `cause` and `meta.attempts`.

The default `{ attempts: 5, maxMs: 2000 }` waits about 50–100, 100–200, 200–400 and 400–800 ms (each wait is half its cap plus a random half, so refused processes spread out). `maxMs` is one deadline for the whole acquisition, attempts included: no attempt starts once it has passed, so the total is at most `maxMs` plus the one attempt in flight at that moment. A connect timeout is retried only once, because it has already waited the whole connect timeout (10 s). Wrong credentials, an unknown database and a refused socket fail at once with `FCT_E070`.

<!-- file: config/retry.ts -->
```ts
import { defineDatabaseConfig, mysql, postgres } from '@factoria-js/database'

export default defineDatabaseConfig({
  default: 'main',
  connections: {
    main: mysql({ url: process.env.DATABASE_URL, connectRetry: { attempts: 4, maxMs: 1500 } }),
    // false: fail on the first refusal, with FCT_E070.
    analytics: postgres({ url: process.env.ANALYTICS_URL, connectRetry: false }),
  },
})
```

### Outage-aware alerting

A failed pool query does not always mean the database is down. `createOutageGuard()` lets an error reporter tell "warn" from "page someone":

- On a connection error, `check()` opens a **fresh** probe connection, outside the pool and without retry, up to `probeAttempts` times (default 3).
- When the server answers, `check()` returns `{ outage: false }`. Log a warning.
- When it does not answer, `check()` returns `{ outage: true, alert }`. `alert` is `true` once per outage per `cooldownMs` (default 5 min) across every process that shares `markerDir`.
- The cooldown lives in a marker **file** (default `os.tmpdir()/factoria-outage-<uid>`). It is not kept in the database or a cache store, because those may be down too.
- The directory is created `0700` and its files `0600`. A directory that is a symlink, owned by another user or writable by others is refused: the guard then probes without a marker (every outage verdict alerts) and logs a warning. Files are never followed through a symlink, and the marker is replaced by writing a temporary file and renaming it.
- A follower whose wait for the prober runs out probes the server itself, so a stale or planted lock can never fake an outage.
- Only one process probes at a time. The prober holds a lock file created with the exclusive `wx` flag. The other processes wait for its verdict and read it, instead of opening more connections to a struggling server. A lock left by a crashed process is taken over once it is stale. Inside one process, concurrent calls share one probe.

<!-- file: outage.test.ts -->
```ts
import { strict as assert } from 'node:assert'
import { mkdtemp } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { createDatabaseManager, createOutageGuard, defineDatabaseConfig, isConnectionError, sqlite } from '@factoria-js/database'

it('classifies a connection error before alerting', async () => {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  const guard = createOutageGuard(db, { markerDir: await mkdtemp(join(tmpdir(), 'outage-')), cooldownMs: 300_000 })
  const warnings: string[] = []
  const alerts: string[] = []

  // In an error reporter (for example a hooks.on('http:error') listener):
  async function report(error: unknown): Promise<void> {
    if (!isConnectionError(error)) return
    const verdict = await guard.check(error)
    if (!verdict.outage) warnings.push('database hiccup, the server answers')
    else if (verdict.alert) alerts.push('database down')
  }

  // The database answers a fresh connection, so this is a warning, not an alert.
  await report(new FactoriaError('FCT_E070', 'pool checkout failed'))
  assert.deepEqual(warnings, ['database hiccup, the server answers'])
  assert.deepEqual(alerts, [])
  await db.close()
})
```

To plug the guard into an app, create it once the `db` binding exists and call it where errors are reported, with `alert` deciding the logger level. Pass the same guard to `health({ outage: { main: guard } })` so that readiness reports `degraded` (still serving) or `down` (503) the same way.

<!-- no-test -->
```ts
hooks.on('app:booted', (app) => {
  const guard = createOutageGuard(app.container.make('db'))
  outage.main = guard // the record given to health({ outage })
  hooks.on('http:error', async (error) => {
    if (!isConnectionError(error)) return
    const verdict = await guard.check(error)
    if (!verdict.outage) logger.warn({ err: error }, 'Database connection error; the server answers a fresh connection')
    else if (verdict.alert) logger.fatal({ err: error }, 'Database is down') // alert transport: once per cooldown
    else logger.error({ err: error }, 'Database is still down')
  })
})
```

## 8. Runtime connections (connection registry)

Some apps connect to client databases whose credentials arrive at run time. `createConnectionRegistry()` keeps one pool per distinct spec, and refuses hosts that are not allowed:

- **Allow-list.** `allowedHosts` takes exact hostnames, IP addresses and IPv4/IPv6 CIDRs. Anything else fails with `FCT_E123` (403). The default is an empty list, which refuses everything.
- **DNS check.** Before the first connection, a hostname is resolved with DNS. It is refused when any of its addresses is loopback, link-local (`169.254.0.0/16`, which includes cloud metadata), private, CGNAT, unique-local (`fc00::/7`), multicast or reserved, unless that network is listed. An IPv6 address that carries an IPv4 address (NAT64 `64:ff9b::/96` and `64:ff9b:1::/48`, 6to4 `2002::/16`, Teredo `2001::/32`) is judged by that IPv4 address. A hostname that is not listed is allowed only when all its addresses are inside listed CIDRs.
- **Pinned address.** The built-in MySQL/PostgreSQL connections use the address that passed the check, so a later DNS answer (rebinding) cannot redirect the pool. TLS still checks the certificate against the hostname.
- **Keys and logs.** The pool key is an HMAC of host, port, database, user, password and ssl. The password is never logged and never appears in an error message.
- **Lifecycle.** Above `maxConnections` (default 50), the least recently used pool is closed. A pool unused for `idleMs` (default 5 min) is closed by an `unref`'d timer. Work that is running finishes first. Call `get()` for each use: a closed pool refuses further queries with `FCT_E070`.
- **Engines.** `engine` is `'mysql'` (default) or `'postgres'`. `connect` replaces how a vetted spec becomes a connection. For example, tests use SQLite. A custom `connect` is not pinned to the vetted address.
- **Driver settings.** `mysql: { timezone: 'server', connectRetry: false, … }` (and `postgres: { … }`) apply `mysql()` / `postgres()` options to every pool the registry opens, still pinned. Target keys there (`url`, `host`, `port`, `database`, `user`, `password`, `ssl`, `pool`) are ignored, so settings can never redirect a pool; the pool size is `poolSize`.

<!-- file: registry.test.ts -->
```ts
import { strict as assert } from 'node:assert'
import { it } from 'node:test'
import { createConnectionRegistry, sqlite } from '@factoria-js/database'

it('reuses one pool per spec and refuses hosts that are not allowed', async () => {
  const registry = createConnectionRegistry({
    allowedHosts: ['db.client-a.example', '10.20.0.0/16'],
    maxConnections: 20,
    idleMs: 60_000,
    poolSize: 3,
    connect: () => sqlite({ file: ':memory:' }), // production: omit, and mysql({...}) is built
  })
  const spec = { host: '10.20.1.5', database: 'sales', user: 'reader', password: 'from-the-request' }
  const db = registry.get(spec)
  assert.equal(registry.get(spec), db)
  assert.equal((await db.rawQuery<{ one: number }>('select 1 as one')).rows[0]?.one, 1)
  assert.throws(() => registry.get({ ...spec, host: '169.254.169.254' }), { code: 'FCT_E123' })
  await registry.closeAll()
})
```

Close every pool on shutdown, for example from a plugin:

<!-- no-test -->
```ts
hooks.on('app:terminating', () => registry.closeAll())
```

## 9. Error codes

| Code | When |
|---|---|
| `FCT_E070` | A connection cannot be opened, or the name is not configured. Passwords are never shown |
| `FCT_E071` | The engine rejected a query. `meta.engineCode` holds the SQLSTATE or engine code, and bound values are not in the message |
| `FCT_E072` | Unsafe migration |
| `FCT_E073` | `firstOrFail()` found no row (HTTP 404) |
| `FCT_E074` | `update()` or `delete()` without `where()` |
| `FCT_E075` | Invalid identifier, operator, pagination value, or cursor |
| `FCT_E076` | Transaction used after commit or rollback |
| `FCT_E122` | The server kept refusing new connections after the connect retries (HTTP 503). `cause` is the last engine error |
| `FCT_E123` | The connection registry refused a runtime host: not on the allow-list, or it resolves to a private or loopback address (HTTP 403) |
| `FCT_E141` | Client SQL refused by `singleStatement`: empty, more than one statement, or unterminated (HTTP 422) |
| `FCT_E142` | A pagination cursor passed to `cursorPaginate()` is malformed or was made for a different ordering (HTTP 422) |
| `FCT_E162` | `backupDatabase()` or `fct db:backup` failed: the dump program is missing, exited with an error, or the upload failed (HTTP 500) |
| `FCT_E165` | A row lock taken with `noWait` is held by another transaction (HTTP 409) |

To inspect the underlying driver error (`{ code?, errno?, sqlState?, message }`) across an `error.cause` chain without exposing SQL text or bound values, call `dbErrorDetails(error)`.

<!-- no-test -->
```ts
import { dbErrorDetails } from '@factoria-js/database'

const details = dbErrorDetails(error)
```

## Commands

The plugin registers the database commands of. Point it at your files with the second argument of `database()`; the defaults are `database/migrations` and `database/seeders`, relative to the app root.

```sh
fct migrate                      # run pending migrations as one batch
fct migrate --dry-run            # print the SQL per migration, change nothing
fct migrate:rollback --steps 2   # revert the last two batches (default 1)
fct migrate:status               # name, batch and run time of every migration
fct db:seed --class 01_users     # run one seeder (default: all, in name order)
fct db:wipe                      # drop every table, after a confirmation
fct db:backup --gzip --keep 7    # dump the connection, keep the newest 7 dumps
```

- `db:backup` writes `storage/backups/<connection>-<timestamp>.sql` (`--output` changes the folder). It runs `pg_dump` for PostgreSQL, `mysqldump` for MySQL and MariaDB, and copies SQLite with `VACUUM INTO`, so a SQLite dump is a SQLite file despite the `.sql` name. Install the dump program on the machine that runs the command. Passwords go through `PGPASSWORD` or `MYSQL_PWD`, never the command line.
- `--connection <name>` picks a connection; migrations run on writers only.
- In production (`APP_ENV=production`) every command that writes needs `--force`. `--dry-run` is allowed without it.
- `db:wipe` always asks for confirmation unless `--force`. It also drops `factoria_migrations`.
- `--json` prints one result document. Errors (`FCT_E070`..`FCT_E076`) print their message and exit with code 1.

## Public entry point

`packages/database/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/database` (design §8). This entry never imports `pg` or
 * `mysql2`: drivers load on first use of their connection.
 */
export type * from './contracts.ts'
export { createDialect, fromDriverValue, instantFrom, literal, quoteWith, toInteger } from './dialects/base.ts'
export type { DialectSpec } from './dialects/base.ts'
export { mysqlDialect } from './dialects/mysql.ts'
export { postgresDialect } from './dialects/postgres.ts'
export { sqliteColumnType, sqliteDialect } from './dialects/sqlite.ts'
export { databaseFromEnv, mysql, postgres, sqlite } from './drivers/index.ts'
export type { DatabaseEngine, MysqlOptions, PostgresOptions, SqliteOptions } from './drivers/index.ts'
export { createDatabaseManager, defineDatabaseConfig } from './manager.ts'
export type { DatabaseManagerOptions } from './manager.ts'
export { createMigrator, defineMigration, defineSeeder } from './migrations.ts'
export type { MigratorOptions } from './migrations.ts'
export { importLaravelMigration, laravelMigrationName } from './laravel.ts'
export type { LaravelImportResult } from './laravel.ts'
export { database } from './plugin.ts'
export { backupDatabase } from './backup.ts'
export type { BackupDisk, BackupExecFile, BackupOptions, BackupResult } from './backup.ts'
export { runMigrations } from './commands.ts'
export type { RunMigrationsOptions } from './commands.ts'
export { dbErrorDetails } from './error-details.ts'
export type { DbErrorDetails } from './error-details.ts'
export { countSql, hasTrailingLimit, pageClientSql, singleStatement, substituteSqlTokens } from './client-sql.ts'
export type { PageClientSqlOptions, PagedClientSql, SubstituteSqlTokensOptions } from './client-sql.ts'
export { compareRanges, copyRange, deleteCopied, missingKeys } from './copy-range.ts'
export type {
  CompareRangesOptions,
  CompareRangesResult,
  CopyRangeOptions,
  CopyRangeResult,
  DeleteCopiedOptions,
  DeleteCopiedResult,
  MissingKeysOptions,
  RangeStats,
} from './copy-range.ts'
export { jsonRow, jsonValue } from './json.ts'
export { createQueryBuilder } from './query/builder.ts'
export type { Runner } from './query/builder.ts'
export { assertUpsertDialect, compileInsertIfAbsent, compileUpsert, hasOnConflict } from './query/upsert.ts'
export { createSchemaBuilder } from './schema.ts'
export { isTransientConnectError, retryDelays } from './retry.ts'
export type { ConnectRetry, ConnectRetryOptions } from './retry.ts'
export { createOutageGuard, isConnectionError } from './outage.ts'
export type { OutageGuard, OutageGuardOptions, OutageVerdict } from './outage.ts'
export { createConnectionRegistry } from './registry.ts'
export type { ConnectionRegistry, ConnectionRegistryOptions, ConnectionSpec } from './registry.ts'
export { connectionSpecSchema } from './connection-schema.ts'
export { databaseEnv } from './env.ts'
export type { DatabaseEnvRules } from './env.ts'
export { rowOf } from './row.ts'
export type { RowReaders } from './row.ts'
```
