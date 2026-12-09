# @factoria-js/orm

- **Version**: `1.2.0`
- **Directory**: `packages/orm`
- **Description**: Factoria ORM: schema-first models, relations, eager loading, mass-assignment and lazy-loading guards, factories, schema diff

## README

# @factoria-js/orm

Schema-first models for Factoria ([design §8](https://github.com/andikamc/factoria/blob/main/docs/design/08-database.md) to). It is built on `@factoria-js/database` and works on SQLite, PostgreSQL and MySQL **(tested)**.

## 1. Define models

<!-- file: models.ts -->
```ts
import { Model, col } from '@factoria-js/orm'

export class User extends Model.define('users', {
  id: col.increments(),
  name: col.string(80),
  email: col.string().unique(),
  isAdmin: col.boolean().default(false),
  active: col.boolean().default(true),
  createdAt: col.timestamp().autoCreate(),
  updatedAt: col.timestamp().autoUpdate(),
}) {
  posts = this.hasMany(() => Post)

  static active = this.scope((query) => query.where('active', true))
}

export class Post extends Model.define('posts', {
  id: col.uuid().primary(),
  userId: col.integer().references('users', 'id', 'cascade'),
  title: col.string(120),
  publishedOn: col.date().nullable(),
}) {
  author = this.belongsTo(() => User, { foreignKey: 'userId' })
}
```

- **Types come from the columns.** `user.createdAt` is a `Temporal.Instant`, and `post.publishedOn` is a `Temporal.PlainDate | null`. A wrong attribute name in `where()`, `orderBy()` or `with()` is a `tsc` error **(tested)**.
- **Primary keys.** `col.uuid().primary()` is a UUIDv7 generated on insert, so it sorts by creation time. `col.increments()` is an auto-increment integer.
- **Column names.** Attribute names become snake_case column names (`createdAt` → `created_at`). Override one with `.column('name')`.
- **Relations.** These are `hasMany`, `hasOne`, `belongsTo` and `belongsToMany`.
  - `hasMany`/`hasOne` default to the foreign key `<owner>Id`.
  - `belongsTo` defaults to `<relation>Id`.
  - `belongsToMany` defaults to a pivot table `role_user` with columns `role_id` and `user_id`.

## 2. Query and load relations

<!-- file: usage.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { diffSchema, renderMigration, useDatabase } from '@factoria-js/orm'
import { Post, User } from './models.ts'

test('models', async () => {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  useDatabase(db)
  // Build the tables straight from the models: the same path as `fct make:migration --diff`.
  const diff = await diffSchema(db, [User, Post])
  assert.equal(diff.createTables.length, 2)
  assert.match(renderMigration(diff), /schema\.createTable\("users"/)
  for (const { table, columns } of diff.createTables) {
    db.schema.createTable(table, (t) => {
      for (const column of columns) {
        // enum and vector columns take a second argument; these models have none.
        if (column.type === 'enum' || column.type === 'vector') assert.fail(`${column.name}: ${column.type} needs options`)
        const built = column.type === 'string' ? t.string(column.name, column.length) : t[column.type](column.name)
        if (column.nullable) built.nullable()
        if (column.unique) built.unique()
        if (column.default !== undefined) built.default(column.default)
        if (column.primary && column.type !== 'increments') built.primary()
      }
    })
  }
  for (const statement of db.schema.toSQL()) await db.rawQuery(statement)

  const ann = await User.create({ name: 'ann', email: 'ann@example.test' })
  await ann.related('posts').create({ title: 'Hello' })

  const users = await User.query().apply(User.active).with('posts').orderBy('name').get()
  assert.deepEqual(users[0]?.posts.map((post) => post.title), ['Hello'])

  const post = await Post.query().with('author').firstOrFail()
  assert.equal(post.author?.name, 'ann')
  await db.close()
})
```

**Lazy loading is forbidden in local and test.** Reading a relation that was not loaded with `with()` throws `FCT_E080`, and the message names the model and the relation, e.g. `User.posts was read but not loaded`. In production the access is logged and the relation reads as empty. Load explicitly with `await model.load('posts')`.

## 3. Write safely

**Mass assignment.** `create()` accepts validator output, an object written in code, or the result of `Model.fill(input, allowList)`. Passing `any` or `unknown` is a type error. `fill()` keeps only the listed attributes, so an `isAdmin` field from a request body is dropped **(tested)**.

<!-- no-test -->
```ts
const user = await User.create(User.fill(ctx.body, ['name', 'email']))
```

**Constraint errors are validation errors.**
- A unique violation becomes `FCT_E083`.
- A foreign key violation becomes `FCT_E084`.

Both are HTTP 422 with the field in `errors`, e.g. `{ "pointer": "#/body/email", "detail": "already taken" }`, instead of a 500.

`save()` only writes changed attributes. Bulk `query().update()` and `query().delete()` skip timestamps and model events (change history still records them, see §5).

## 4. Race-safe upsert, firstOrCreate and updateOrCreate

A find-then-insert races: two requests both find nothing and both insert, and the loser gets a duplicate-key error (a 500). These three methods are safe under concurrency on SQLite, PostgreSQL, MySQL and MariaDB **(tested with at least 20 concurrent calls on each)**.

- **`Model.upsert(rows, { uniqueBy, update? })`** writes one statement per batch of 500 rows and returns the affected count as the engine reports it (MySQL counts an updated row as 2).
  - `update` defaults to every given attribute except `uniqueBy`, the primary key and `autoCreate` timestamps.
  - `update: []` leaves existing rows untouched.
  - `autoUpdate` timestamps are refreshed whenever something is updated.
  - PostgreSQL and SQLite need a unique index on exactly the `uniqueBy` columns.
- **`Model.firstOrCreate(lookup, values?)`** finds a row matching every attribute of `lookup`, else inserts `lookup` + `values`. If the insert loses a race, it re-reads with the lookup and returns the winner's row.
- **`Model.updateOrCreate(lookup, values)`** does the same, then writes `values` to a found row.

The SQL each engine gets for `upsert([…], { uniqueBy: ['code'], update: ['name'] })`:

| Engine | Statement |
|---|---|
| PostgreSQL, SQLite, libSQL | `insert into "t" ("code", "name") values (…) on conflict ("code") do update set "name" = excluded."name"` (`do nothing` for `update: []`) |
| MySQL, MariaDB | ``insert into `t` (`code`, `name`) values (…) on duplicate key update `name` = if(`code` <=> values(`code`), values(`name`), `name`)`` (`` `code` = `code` `` for `update: []`) |
| Any other dialect (mssql, oracle, …) | throws `FCT_E075` instead of guessing; use `firstOrCreate()`, which works everywhere |

MySQL has no conflict target, so `on duplicate key` also fires for a collision on *another* unique key. The `if(key <=> values(key), …)` guard then leaves that row unchanged, so a row with a different key is never overwritten.

**A different row is never reused or overwritten.** `firstOrCreate()` and `updateOrCreate()` reuse a row only if it matches the whole lookup. If the new row's unique key is held by a row that does not match (`{ code: 'A', region: 'eu' }` when `A` exists in `us`), they throw `FCT_E120` (409).

How they interact with existing model behaviour:
- **Soft deletes.** A soft-deleted row is not found. If it still holds the unique key, the call throws `FCT_E120` and says so. Restore the row or delete it for good first.
- **Timestamps, UUIDv7 keys.** Filled on insert, as with `create()`.
- **Transactions.** Pass `trx` as the last argument. On PostgreSQL and SQLite the insert is `on conflict do nothing`, so losing a race raises no error and does not abort the transaction. On MySQL the re-read is a locking read, so it sees the winner's committed row inside `REPEATABLE READ`.
- **PostgreSQL `REPEATABLE READ` / `SERIALIZABLE`.** There the transaction's snapshot cannot see the winner's row, so PostgreSQL aborts the whole transaction with a serialization failure (40001). `firstOrCreate()` reports it as `FCT_E120` with `meta.retryable: true`: retry the whole transaction, or run it under `READ COMMITTED` (the PostgreSQL default), where the lost race is handled.
- **NULL in `uniqueBy`.** SQL unique indexes treat NULLs as distinct, so a row whose `uniqueBy` column is null never conflicts and `upsert()` inserts a new row every time. Keep `uniqueBy` columns `not null`.
- **MySQL 8 deprecation warning.** MySQL 8.0.20+ logs warning 1287 ("'VALUES function' is deprecated") for `values(col)` inside `on duplicate key update`; MariaDB does not. The statement is still correct on MySQL 8.4 and 9; the row-alias form (`… as new … new.col`), which MariaDB does not accept, will replace it once the driver tells the two servers apart.
- **Tenancy.** `tenantScoped(Model)` only wraps `query()`, `create()` and `find()`. Put the tenant column in the lookup yourself (`{ tenantId, code }`), and include it in the unique index.

## 5. Change history

`Model.define(…, { history: true })` (or `history: { table, limit, redact, actor }`) records every changed column, old → new, into `model_changes`. Each entry holds the table, the primary key, the event, the actor and the time. It covers:
- `save()`, `delete()`, `restore()` and `forceDelete()`
- `upsert()` and `firstOrCreate()`
- bulk `query().update()` and `query().delete()`, which skip model events

For a bulk write, the affected rows' old values are read first, in keyset chunks of 1 000. If more rows match than `limit` (default 1 000), one summary entry `{ rows, values }` is recorded instead of one entry per row.

- **Actor.** By default, the actor that core's `setActor()` stored on the request context. Pass `actor: () => id | { id, type }` to use your own resolver.
- **Redaction.** Attributes listed in `redact`, and names the logger treats as secret (`password`, `token`, `secret`, …), are stored as `"[REDACTED]"`.
- **History never fails the write.** If the history insert fails (for example, the table is missing), it is logged as `FCT_E121` and the write is kept. Inside a transaction the history insert runs in a savepoint, so a failure does not abort the transaction on PostgreSQL.

Create the table with a migration, `export default modelChangesMigration()`, or with `await createModelChangesTable(db)`.

## 6. Dedupe

`Model.dedupe({ by, keep: 'min' | 'max', dryRun?, force?, chunkSize? })` finds duplicate groups with a grouped subquery (MIN/MAX of the primary key per key, then every other id, with no self-join). It removes the losers in chunks of 1 000 and returns `{ groups, removed, tag }`.

- **Soft-deleting models.** The losers are soft-deleted.
- **Other models.** Dedupe refuses unless you pass `force: true`, which deletes the losers for good and keeps a snapshot of each row.
- **Sensitive attributes.** A snapshot is the whole row in plain text in the history table. On a model with sensitive attributes (the history `redact` list, or names the logger treats as secret such as `password` or `token`), `force: true` alone is refused (`FCT_E082`); add `snapshotSensitive: true` only when the history table is protected like the model's own table, or give the model soft deletes.
- **Null keys.** Rows with a null in a `by` column are never duplicates.
- **Dry run.** `dryRun: true` only counts.

`Model.restoreDeduped(tag)` brings back exactly the rows that dedupe removed. A row that was already deleted before, or was deleted or restored again since, is left alone. A second restore with the same tag changes nothing. Tags live in the change-history table, so dedupe needs it even on models without `history`. Each chunk's tags are written in the same transaction as the removal.

<!-- file: writes.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { Model, col, createModelChangesTable, useDatabase } from '@factoria-js/orm'

class Customer extends Model.define(
  'customers',
  {
    id: col.increments(),
    code: col.string(40).unique(),
    region: col.string(20),
    name: col.string(80),
    pin: col.string(10).nullable(),
    deletedAt: col.timestamp().nullable(),
  },
  { softDeletes: true, history: { redact: ['pin'] } },
) {}

test('race-safe writes, history and dedupe', async () => {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  useDatabase(db)
  db.schema.createTable('customers', (t) => {
    t.increments('id')
    t.string('code', 40).unique()
    t.string('region', 20)
    t.string('name', 80)
    t.string('pin', 10).nullable()
    t.timestamptz('deleted_at').nullable()
  })
  for (const statement of db.schema.toSQL()) await db.rawQuery(statement)
  await createModelChangesTable(db)

  // 20 concurrent requests, one row, no duplicate-key errors.
  const results = await Promise.all(Array.from({ length: 20 }, () => Customer.firstOrCreate({ code: 'C1', region: 'eu' }, { name: 'Ann' })))
  assert.equal(new Set(results.map((customer) => customer.id)).size, 1)

  // The unique code belongs to a row in another region: refused, not overwritten.
  await assert.rejects(() => Customer.updateOrCreate({ code: 'C1', region: 'us' }, { name: 'Bo' }), (error) => isFactoriaError(error) && error.code === 'FCT_E120')

  await Customer.upsert([{ code: 'C2', region: 'eu', name: 'Ann', pin: '1234' }], { uniqueBy: ['code'] })

  // A bulk update is recorded per row, with the old value read before the write; pin is redacted.
  await Customer.query().where('region', 'eu').update({ name: 'Ann B.', pin: '9999' })
  const entries = await db.from('model_changes').where('event', 'bulkUpdate').get()
  assert.ok(entries.some((entry) => entry.old_value === '"Ann"' && entry.new_value === '"Ann B."'))
  assert.ok(entries.filter((entry) => entry.column_name === 'pin').every((entry) => entry.new_value === '"[REDACTED]"'))

  // Both rows are now (region, name) duplicates: keep the oldest, then undo.
  const { groups, removed, tag } = await Customer.dedupe({ by: ['region', 'name'], keep: 'min' })
  assert.deepEqual([groups, removed, await Customer.query().count()], [1, 1, 1])
  assert.equal(await Customer.restoreDeduped(tag!), 1)
  assert.equal(await Customer.query().count(), 2)
  await db.close()
})
```

## 7. Factories and generators

<!-- no-test -->
```ts
import { defineFactory } from '@factoria-js/orm'

export const users = defineFactory(User, ({ sequence }) => ({ name: `user ${sequence}`, email: `user${sequence}@example.test` }))
await users.createMany(3)
await users.state({ isAdmin: true }).create()
```

Register `orm()` after `database()` in `factoria.config.ts`. It connects the models to the `'db'` binding and adds two commands:

```sh
fct make:model Invoice --migration     # app/models/invoice.ts + a create_invoices migration
fct make:migration add_paid_on --diff  # compares app/models with the database, writes what is missing
fct migrate
```

`--diff` writes one migration with the missing tables and columns. Columns that exist in the database but in no model are listed as warnings and never dropped.

## 8. Error codes

| Code | When |
|---|---|
| `FCT_E073` | `findOrFail()` / `firstOrFail()` found nothing (404) |
| `FCT_E080` | An unloaded relation was read (local and test) |
| `FCT_E081` | `create()`, `make()` or `merge()` got something that is not an object |
| `FCT_E082` | An unknown attribute or relation name, a reserved attribute name, or a missing primary key |
| `FCT_E083` | Duplicate value for a unique column (422) |
| `FCT_E084` | Foreign key violation (422) |
| `FCT_E075` | `upsert()` on a dialect it has no SQL for (mssql, oracle, …) |
| `FCT_E120` | `firstOrCreate()` / `updateOrCreate()`: the unique key is held by a row that does not match the whole lookup, or by a soft-deleted match (409) |
| `FCT_E121` | Change history could not be recorded (logged only; the write was kept) |
| `FCT_E024` | An encrypted column was searched with an unsupported operator, given a non-string value for a search, or has no blind-index key (names the model, column and operation) |
| `FCT_E030` | An encrypted value failed to decrypt with every key the app holds |
| `FCT_E082` | `dedupe()` on a model with encrypted columns and no soft deletes (use soft deletes or `{ dryRun: true }`) |

## 9. Optimistic locking and slugs

A model with `version: 'lockVersion'` fails a save whose row changed since it was read, with `FCT_E149` (stale model), so two editors cannot silently overwrite each other. The version column is bumped on every save.

`slug: { from: 'title' }` derives a URL slug from another attribute when the row is created, and `uniqueSlug` appends a suffix when the slug is taken. `scope` limits uniqueness to rows sharing those attributes (for example a tenant).

```ts
import { Model, col } from '@factoria-js/orm'

export class Article extends Model.define(
  'articles',
  {
    id: col.increments(),
    title: col.string(120),
    slug: col.string(60).nullable(),
    lockVersion: col.integer().default(0),
    tenantId: col.integer().default(1),
  },
  { version: 'lockVersion', slug: { from: 'title', maxLength: 60, scope: ['tenantId'] } },
) {}
```

## 10. Encrypted columns

`col.encrypted()` stores a string as AES-256-GCM ciphertext, bound to its table and column. The model still reads and writes plain strings; plaintext never reaches the database, the change history, or an error message.

```ts
import { Model, col } from '@factoria-js/orm'

export class Patient extends Model.define(
  'patients',
  {
    id: col.increments(),
    name: col.encrypted(),
    email: col.encrypted({ deterministic: true }),
    note: col.encrypted().nullable(),
  },
  { history: true },
) {}
```

- **Search** works only on `deterministic: true` columns. `where(col, value)`, `where(col, '=', value)` and `whereIn()` search a blind index (`<column>_bidx`, an HMAC of the value). A non-deterministic column is not searchable.
- **Refused** with `FCT_E024`, naming the model, column and operation: `like`, ranges (`whereBetween`), `whereNotIn`, `orderBy`, `orWhere`, and any search on a non-deterministic column.
- **Blind-index columns**: a deterministic column needs a `<column>_bidx` text column in its table.
- **Keys**: the app encrypter must come from `createEncrypter()` in `@factoria-js/core`, which provides blind indexes. Otherwise setting the encrypter throws `FCT_E024`.

## 11. Query from a request

`queryFromRequest()` turns a request's query string into an ORM query, and refuses every name the allow-lists do not list with `FCT_E157`. Values are always bound parameters; column names come only from the options.

```ts
import { Model, col, exact, partial, queryFromRequest, range, scope } from '@factoria-js/orm'

export class Post extends Model.define(
  'posts',
  {
    id: col.increments(),
    title: col.string(120),
    body: col.text(),
    authorId: col.integer(),
    publishedOn: col.timestamp().nullable(),
  },
) {}

export async function listPosts(request: Readonly<Record<string, string | string[]>>) {
  return queryFromRequest(Post, request, {
    allowedFilters: [
      partial('title'),
      exact('author', 'authorId'),
      range('publishedOn'),
      scope('published', (query) => query.whereNotNull('publishedOn')),
    ],
    allowedSorts: ['title', 'publishedOn'],
    defaultSort: '-publishedOn',
    allowedFields: ['title', 'publishedOn'],
    resource: 'posts',
  }).paginate(1, 20)
}
```

- `partial(name, column?)` matches text literally: `filter[title]=50%_off` finds the text `50%_off`, and `%` and `_` never act as wildcards.
- `exact`, `range` and `scope` work as before.
- `fields=title,publishedOn` or `fields[posts]=title,publishedOn` select only those attributes. The primary key is always kept. Names outside `allowedFields` are refused with `FCT_E157`. Without `allowedFields`, `fields` is ignored.
- `partial` and `fields` are refused on encrypted columns, so `partial` on an encrypted column throws `FCT_E024`.
- **Change history** records `[ENCRYPTED]` for an encrypted attribute, old and new, never the value.
- **Hard dedupe** on a model with encrypted columns is refused (`FCT_E082`) unless it has soft deletes or runs with `{ dryRun: true }`, because a hard delete would copy the values into history.

### Key rotation

1. Set `APP_KEY` to the new key and `APP_PREVIOUS_KEYS` to the old one, then deploy. Reads decrypt with either key, and searches match rows written under either key.
2. Run a one-off job that rewrites every encrypted value under the current key:

   ```ts
   import { Patient } from './patient.ts'

   const rewritten = await Patient.reencrypt({ batchSize: 500 })
   console.log(`re-encrypted ${rewritten} rows`)
   ```

3. Once the job has finished, remove the old key from `APP_PREVIOUS_KEYS` and deploy again.

`reencrypt()` changes only the encrypted and blind-index columns, keeps soft-deleted rows, and writes no history.

## 12. Several apps in one process

The `orm()` plugin binds its database, lazy-loading mode and logger to its own app's container, and the encrypter comes from that container too. Two apps in one process therefore keep their own database, logger and encryption key, while code running inside `container.run()` reads the active app's values. Outside a container (standalone scripts and tests) the models fall back to the module-level values that `useDatabase()` and `useEncrypter()` set.

## Public entry point

`packages/orm/src/index.ts`

```ts
/** Public API of `@factoria-js/orm` (design §8). */
export type * from './contracts.ts'
export { col } from './columns.ts'
export { diffSchema, isEmptyDiff, renderMigration } from './diff.ts'
export { defineFactory } from './factory.ts'
export { createModelChangesTable, modelChangesMigration } from './history.ts'
export { Model, relationsOf, useDatabase } from './model.ts'
export { useEncrypter } from './encryption.ts'
export { orm } from './plugin.ts'
export { prunable, pruneModels } from './prune.ts'
export { exact, partial, queryFromRequest, range, scope } from './query-from-request.ts'
export type { FilterSpec, QueryFromRequestOptions } from './query-from-request.ts'
```
