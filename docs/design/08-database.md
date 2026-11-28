# 8. Database

## Driver contract

```ts
export interface DatabaseDriver {
  readonly name: string
  dialect: Dialect        // query compilation: quoting, placeholders, limit, returning, upsert, DDL
  connect(config: unknown): Promise<Connection>   // pool, query, stream, transaction, savepoint
}
```

A third-party driver implements `Dialect` + `Connection` and must pass the `@factoria-js/database/conformance` suite. The suite runs against real MySQL, MariaDB and PostgreSQL server containers started with the docker CLI ([ADR 0009](../adr/0009-database-engines-through-docker-cli.md)) and against `node:sqlite` in memory.

## Multiple connections

```ts
// config/database.ts
export default defineDatabaseConfig({
  default: 'main',
  connections: {
    main: sqlite({ file: 'storage/app.db' }),             // the default engine (ADR 0011)
    shop: mysql({ url: env('SHOP_DATABASE_URL') }),        // MySQL or MariaDB (ADR 0012)
    analytics: postgres({ url: env('ANALYTICS_URL') }),
    legacy: mysql({ host: env('MYSQL_HOST'), database: 'legacy' }),
    report: mssql({ host: env('MSSQL_HOST'), user: env('MSSQL_USER'), password: env('MSSQL_PASSWORD'), database: 'reports' }),   // @factoria-js/mssql
  },
})
```

## Query builder

```ts
const rows = await db.from('orders')
  .select('id', 'total')
  .where('status', 'paid')
  .whereBetween('created_at', [from, to])
  .orderBy('created_at', 'desc')
  .paginate(1, 50)

await db.transaction(async (trx) => { /* … */ })
db.connection('report').rawQuery('SELECT …', [id])
```

`stream()` yields rows one at a time on every engine, so an export of millions of rows uses constant memory. On SQLite a stream reads through its own read-only connection and does not hold up other queries.

## Resilience and runtime connections

- **Exhausted connection limits** (MySQL/MariaDB 1040, 1203, 1226; PostgreSQL 53300) and connect timeouts are retried with jittered backoff within one deadline (`connectRetry`, 2 s by default), then fail with `FCT_E122` (503). Only taking a connection is retried, never a query.
- **Outage-aware alerting.** `createOutageGuard()` lets an error reporter check with a fresh connection whether the server is really down, and alert once per cooldown. The marker is a private file, because the database and the cache may be what is down.
- **Databases known only at run time** (a client's own database, a tenant's server): `createConnectionRegistry()` keeps a bounded set of pools keyed by the connection spec. Hosts must be on an allow-list; a name that resolves to a loopback, private or link-local address (also hidden inside IPv6) is refused unless that network is listed, and the pool is pinned to the address that passed the check.

## ORM (`@factoria-js/orm`)

Models are defined **schema-first** without decorators, so column types are inferred and migrations can be generated from the schema diff.

```ts
export class User extends Model.define('users', {
  id: col.increments(),
  name: col.string(),
  email: col.string().unique(),
  createdAt: col.timestamp().autoCreate(),
}) {
  posts = this.hasMany(() => Post)

  static active = scope((q) => q.where('active', true))
}

const users = await User.query().apply(User.active).with('posts').paginate(1, 20)
```

```bash
fct make:model User --migration --factory
fct make:migration --diff     # compare model schema with the database, write a migration
fct migrate
```

Rules that prevent common ActiveRecord bugs:

- **Lazy loading is forbidden by default in dev and test.** Accessing a relation that was not loaded with `with()` throws an error naming the model and relation. In production it is only logged.
- **Explicit mass assignment.** `User.create(input)` accepts only validator output or an object built with `User.fill(input, ['name', 'email'])`. Unlisted fields are ignored, like `cast()` in Ecto.
- **Constraint errors become validation errors.** Unique and foreign key violations from the database map to field errors (`email: already taken`), not a 500.
- **Find-or-create does not race.** `upsert()`, `firstOrCreate()` and `updateOrCreate()` stay correct when many requests ask for the same row at once, and never reuse or overwrite a row that does not match the whole lookup (`FCT_E120`).
- **Who changed what.** A model with `history: true` records each changed column with the actor (from `currentActor()`), including bulk `query().update()`, which skips model events. A failure to record history never fails the write.

## Reporting (`@factoria-js/reports`)

Data-heavy apps repeat the same machinery for every report. `@factoria-js/reports` provides it once: tracked exports that stream to a file on a disk and are fetched by their owner through a signed link; staged imports that resume after a crash, return rejected rows and roll back; a filter DSL, a server-side datatable helper, and datasets and widgets for dashboards. All of them accept only fields the app declares, and the request never writes SQL text.

## Search (`@factoria-js/search`)

A model is marked searchable and its index updates automatically when data changes (Laravel Scout pattern).

```ts
export class Report extends Model.define('reports', { /* … */ }) {
  static searchable = searchable({
    fields: { title: { weight: 2 }, body: {} },
    filters: ['region', 'createdAt'],
  })
}

const results = await Report.search('october revenue').where('region', 'west-java').paginate(1, 20)
```

| Driver | Engine | Notes |
|---|---|---|
| `database` (built-in) | PostgreSQL `tsvector` + GIN index, MySQL `FULLTEXT` (also MariaDB), SQLite FTS5 | No extra server. FTS5 works in the built-in `node:sqlite` **(tested)** |
| `@factoria-js/meilisearch`, `@factoria-js/typesense` | Dedicated search server | Typo tolerance, faceting, better relevance |
| `@factoria-js/opensearch` | OpenSearch / Elasticsearch | Very large data and analytics |

- The index is updated through model hook → queue → **outbox**, so it never falls behind when a process dies after commit.
- `fct search:import Report` and `fct search:flush Report` rebuild or clear an index.
- Third-party drivers implement the `SearchDriver` contract and pass `@factoria-js/search/conformance`.
