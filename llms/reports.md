# @factoria-js/reports

- **Version**: `1.3.0`
- **Directory**: `packages/reports`
- **Description**: Factoria reports: tracked exports, staged imports with resume and rollback, filter DSL, datatable protocol, datasets and widgets

## README

# @factoria-js/reports

Generic reporting machinery: tracked exports, staged imports with resume and rollback, a declared-only filter DSL, the server-side datatable protocol, and datasets with widget queries. Every piece accepts only names the code declares. Request values are always bound and never become SQL.

Error codes: `FCT_E126` export already running (409), `FCT_E127` import failed (422), `FCT_E128` unknown report field (400), `FCT_E129` rollback refused (409).

## Tables

Create the four tables with one migration, `export default reportsMigration()`, or call `createExportTables(db)` and `createImportTables(db)` at deploy time. Row payloads are `json` columns: MySQL/MariaDB `json` (up to 1 GB), PostgreSQL `jsonb`, SQLite text. So a staged row may hold large fields on every engine; `text` would cap it at 64 KB on MySQL.

| Table | Columns | Indexes |
|---|---|---|
| `export_runs` | `id`, `export_key`, `user_id`, `active_key` (unique; set only while queued/running), `params_hash`, `params` (json), `status` (queued → running → done \| failed \| expired), `row_count`, `byte_count`, `path`, `error`, `attempts`, `disk`, `started_at`, `finished_at`, `heartbeat_at`, `expires_at`, `created_at` | unique `active_key`; `(status, heartbeat_at)` sweeper; `(status, expires_at)` prune; `(user_id, created_at)` "my exports" |
| `import_batches` | `id`, `name`, `owner_id`, `status` (see the state machine below), `locked_by`, `locked_at`, `total`, `valid_count`, `rejected_count`, `committed_count`, `error`, `created_at`, `updated_at` | `(status, updated_at)` prune; `(owner_id, created_at)` "my imports" |
| `import_batch_rows` | `id`, `batch_id`, `line` (physical line in the file; the header is line 1), `data` (json, source row), `parsed` (json, validated values), `key_hash`, `status` (staged \| valid \| rejected \| committed), `errors` (json) | `(batch_id, status, id)` |
| `import_row_changes` | `id`, `batch_id`, `line`, `record_id`, `action` (created \| updated), `before_values` (json), `after_values` (json), `reverted_at`, `created_at` | `(batch_id, id)` |

## 1. Exports

`defineExport({ name, params, columns, query, format? })` declares an export:
- `params` is a **required** Standard Schema; use `schema.object({})` when the export takes none.
- Params come from a request and reach `query`. They must be a plain JSON object of at most 64 KB, and keys such as `__proto__` are refused with `FCT_E042`.
- Row scoping belongs in `query`, from `ctx.user` / `ctx.actor`, never from params.

`createExports({ database, queue, disks })` runs them:

1. `exports.request(definition, params, { user, disk })` writes a `queued` run and dispatches a job.
2. The job streams the query's rows through the writer into a temporary file, one row at a time, so memory stays constant. Tested: 200 000 rows with bounded heap.
3. The job uploads the file with `disk.putFile` (or a stream to `disk.put`) and marks the run `done`.
4. `exports.downloadUrl(runId, { user, expiresInSeconds })` returns a signed temporary URL from the disk.

Behaviour:
- **Ownership.** `find(runId, { user })`, `downloadUrl(runId, { user })`, `exportEvents(exports, runId, { user })` and `list({ user })` filter by `user_id`. Another user's run reads exactly like a missing one: `undefined`, or `FCT_E073` (404), so its existence never leaks. `findAny(runId)` is the one unchecked read, named for admin tools; never call it with a run id from a request without your own authorization check.
- **One run per export and user.** While one runs, a second request fails with `FCT_E126` (409). The error does not echo the running run's id. The guard is a unique `active_key` column, so it holds across processes and is released by the same statement that ends the run.
- **Never stuck in `running`.** Any error marks the run `failed` with the message: in the query, the writer, or the upload.
  - A running export writes `heartbeat_at` every `heartbeatMs` (default 15 s) on a timer, whatever its row rate.
- **Stall and timeout (opt-in, off by default).** `createExports({ stallMs })` aborts a run whose rows stop moving for `stallMs`: the query and the writer are cancelled and the run fails with `FCT_E138`. `createExports({ timeoutMs })` aborts a whole run after that many milliseconds and fails it with `FCT_E143`. Both go through the normal failure path, so the run's temporary file is removed.
- **Attach to an active run.** `request(definition, params, { user, onActive: 'attach' })` returns the user's active run of the same export when its params are identical. A different params hash still throws `FCT_E126`. The default `'error'` throws `FCT_E126`, as before.
- **Visibility.** `defineExport({ visibility: 'public' })` stores the file as public; the default `'private'` is unchanged. The run's abort signal is passed to the disk write.
  - `exports.sweepStale()` fails runs whose heartbeat is older than `staleMs` (default 10 min; at least 2 × `heartbeatMs`). So a slow query or a slow row source is never swept, but a dead worker is. Schedule it every few minutes.
  - A run claims its upload with a conditional update. If it is swept anyway, its uploaded file is deleted, and a job that arrives after its run was swept does nothing.
- **Download links.** Default 15 min. More than 7 days is refused (`FCT_E042`), and a link never outlives the run's `expires_at`.
- **Progress.** Progress events (`reports.export.progress`) go to the `events` emitter every `progressEvery` rows and on every status change. `exportEvents(exports, runId, { user, pollMs?, timeoutMs? })` is an SSE source for `sse()` from `@factoria-js/http`:
  - Its first event is the current state.
  - When no local event arrives for `pollMs` (default 2 s), it reads the run row. So it also ends when the worker is another process.
  - It ends at done, failed or expired, or with `FCT_E073` after `timeoutMs` (default 1 h).
- **Stage and meta.** A tracked run can record what it is doing (`ctx.stage(text)`, at most 120 characters) and a JSON object (`ctx.meta(value)`, at most 64 KiB; larger values fail the run). Both are read back on the run as `stage` and `meta`. They need the separate `reportsStageMigration()`: an app that has not run it still exports, and `stage()` and `meta()` become no-ops with one warning that names the migration.
- **Persistent idempotency (`idempotencyKey`).** `request(definition, params, { user, idempotencyKey })` stores the key per `(owner, key)` and keeps it after the run finishes, so retries return the existing run (in any status) instead of starting a new one. Needs `reportsIdempotencyMigration()`; without the column, passing `idempotencyKey` throws `FCT_E082` naming the migration, while requests without `idempotencyKey` are unchanged.
- **Reuse recent done runs (`reuseDoneMs`).** `request(definition, params, { user, reuseDoneMs })` returns the most recent `done` run of the same export key, user, and params if it finished within `reuseDoneMs` ms.
- **Wait for completion (`wait` and `waitMs`).** `exports.wait(runId, { user }, { timeoutMs?, pollMs? = 500, signal? })` resolves once the run reaches a terminal status, rejects with `FCT_E143` on `timeoutMs`, and aborts on `signal`. Passing `waitMs` to `request()` waits up to that many ms and returns the finished run if ready, else returns the `queued`/`running` run (so the caller can answer `202`).
- **Pruning.** `exports.pruneExpired(now?, { graceMs? })` marks runs past `expires_at` as `expired` and deletes their files (including every part of a split export). Rows of expired and failed runs are deleted after `graceMs` (default 30 days). File retention is `retainMs`, default 24 h. Schedule it daily.
- **Several sheets.** `defineExport({ sheets: [{ name, columns, query }, …], format: xlsxWriter() })` writes each sheet with its own query into one workbook, in order. `sheets` is exclusive with `columns` and `query`, and csv or ndjson refuse it at definition time (FCT_E082). The progress `rows` count covers every sheet, and the timeout, stall and abort apply to the whole run.
- **Error code.** A failed run whose stage migration ran has `errorCode` on the run, for example `FCT_E143` for a timeout. The code is kept in `meta.error.code`, and `error` still holds the message. Without `reportsStageMigration()`, `errorCode` is `undefined`.
- **Formats and split output.** CSV follows RFC 4180 by default: `,` delimiter, CRLF line ends, quotes doubled. `csvWriter({ delimiter?, lineEnding?, nullValue?, sanitizeNewlines?, header?, bom?, csvInjection? })` also supports a custom single-character `delimiter` (not `"`, CR, or LF; quoting adapts automatically), `lineEnding: '\r\n' | '\n'`, `nullValue` (default `''`), and `sanitizeNewlines` (replaces CR/LF inside values with a space). `Date` and `Temporal` (`PlainDate`, `Instant`, `ZonedDateTime`, `PlainDateTime`) serialize as ISO text, and non-finite numbers (`NaN`, `±Infinity`) write as empty in CSV (`null` in NDJSON). A cell whose first non-space character is `=`, `+`, `-` or `@` (including the full-width forms `＝ ＋ － ＠`), or that starts with a tab, CR, vertical tab or form feed, is neutralised so spreadsheets do not run it as a formula; spaces include NBSP and other Unicode spaces. Numbers stay numbers. The neutralisation is chosen per writer with `{ csvInjection }`: `'prefix'` (default) puts a leading apostrophe, `'tab'` puts a leading tab inside the quotes (this survives an Excel save/re-open, at the cost of the tab becoming part of the value when the file is read back), and `'off'` writes the value as-is. NDJSON writes one object per line. `splitWriter(writer, { maxBytes?, maxRows?, repeatHeader? = true })` wraps a streaming writer so `createExports()` splits output into numbered part files (`<runId>-0001.<ext>`, …), records `{ path, rows, bytes, sha256 }` per part in `run.meta.parts`, and supports `downloadUrl(runId, { user, part })`. For XLSX use `format: xlsxWriter()` from `@factoria-js/spreadsheet/reports`, which streams the workbook with flat memory. A custom writer is an `ExportWriter` (`{ extension, contentType, start, row, end }`); one that must own its output file (a ZIP container) implements `open(file, columns, signal)` instead, returning `{ row, close }`, and the run's signal aborts it when the run is lost.

<!-- file: exports.test.ts -->
```ts
import assert from 'node:assert/strict'
import { mkdtempSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { createQueue } from '@factoria-js/queue'
import { createExportTables, createExports, defineExport } from '@factoria-js/reports'
import { local } from '@factoria-js/storage'
import { schema } from '@factoria-js/validator'

const invoices = defineExport({
  name: 'invoices',
  params: schema.object({ status: schema.enum(['open', 'paid']) }),
  columns: ['id', { key: 'customer', label: 'Customer' }],
  // Scope rows by the requesting user here, from ctx.user, never from params.
  query: ({ status }, ctx) => ctx.db.from('invoices').where('owner_id', Number(ctx.user)).where('status', status).orderBy('id'),
})

test('a tracked export', async () => {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  await db.rawQuery('create table invoices (id integer primary key, owner_id integer, customer text, status text)')
  await db.from('invoices').insert([{ id: 1, owner_id: 42, customer: '=cmd()', status: 'open' }, { id: 2, owner_id: 42, customer: 'Bo', status: 'open' }, { id: 3, owner_id: 7, customer: 'Cy', status: 'open' }])
  await createExportTables(db)

  const disk = local({ root: mkdtempSync(join(tmpdir(), 'exports-')), baseUrl: 'https://files.example' })
  // `sync` runs the job inline; production uses the database queue driver and `fct queue:work --queue=exports`.
  const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })

  const run = await exports.request(invoices, { status: 'open' }, { user: 42 })
  assert.equal(run.status, 'done')
  assert.equal(new TextDecoder().decode(await disk.get(run.path!)), "id,Customer\r\n1,'=cmd()\r\n2,Bo\r\n")
  assert.match(await exports.downloadUrl(run.id, { user: 42 }), /signature=/)
  // Another user cannot see the run at all.
  assert.equal(await exports.find(run.id, { user: 7 }), undefined)
  await assert.rejects(() => exports.downloadUrl(run.id, { user: 7 }), { code: 'FCT_E073' })
  await db.close()
})
```

<!-- no-test -->
```ts
// Adds stage, meta, and idempotency_key to export_runs. Run after reportsMigration().
import { reportsIdempotencyMigration, reportsMigration, reportsStageMigration } from '@factoria-js/reports'

export default [reportsMigration(), reportsStageMigration(), reportsIdempotencyMigration()]
```

<!-- no-test -->
```ts
// An SSE route that forwards the signed-in user's run.
router.get('/exports/:id/events', (ctx) => sse(ctx, exportEvents(exports, ctx.params.id, { user: ctx.auth.user.id })))
```

## 2. Staged imports

`defineImport({ name, target, key, columns, mode })` declares an import:
- `target` is a model.
- `key` holds the attributes of a unique index.
- `columns` is a Standard Schema that validates one row; its output keys are model attributes.
- `mode` is `'upsert'` (default, uses orm `upsert`) or `'insert'`.

`createImports({ database, csv? })` runs the phases:

- **stage.** `stage(definition, source, { user })` streams the source into `import_batch_rows` in chunks of 500 and records the owner: `user`, else `currentActor()?.id`.
  - A source is `{ csv }` or `{ ndjson }` (text, a byte stream, or an async iterable of chunks), or `{ rows }`, an async iterable of objects, so an app can plug in an XLSX reader.
  - Rows are null-prototype objects, so a `__proto__` header is an ordinary column.
  - Limits apply while reading: `csv.maxFields` (default 10 000 per record) and `csv.maxFieldBytes` (default 1 MB per field and per NDJSON line).
  - A malformed source fails the batch for good (`stage_failed`) with `FCT_E127` and the line: bad quoting, an unclosed quote, invalid UTF-8, a limit, or a reader error. A partial file is never validated or committed; stage it again.
- **validate.** Runs the schema on every row and records errors per row; the batch goes on past them. A key repeated within the batch is rejected after its first line. Keys are compared byte-exact, so `K` and `K ` are different keys even where the database's collation would equal them.
- **commit.** Writes valid rows in chunks of `chunkSize`. Each chunk is one transaction, which also stores:
  - the row statuses;
  - the batch's `committed_count` and lease;
  - the `import_row_changes`: the previous row for an update, the id for a create, and the row as written.

  A chunk that fails is retried row by row, so only the bad rows are rejected.
- **resume.** A crash loses at most the chunk in flight. The batch becomes `failed` and `commit(batchId)` again, from any process, continues with the rows not yet committed. Nothing is written twice.
- **rejected rows.** `rejectedRows(batchId, { user })` streams them in line order with their errors, ready for a download. Lines are physical lines in the file; the header is line 1.
- **rollback.** `rollback(batchId, { user, force? })` reverses changes newest first, in chunks:
  - updated rows get their previous values back;
  - created rows are deleted (soft-deleted when the model soft-deletes).

  If any row changed since the import (compared with the stored post-import row), the whole rollback is refused with `FCT_E129` before anything is written, unless you pass `{ force: true }`. A row edited during the rollback stops it at that chunk (`rollback_failed`); review it and run `rollback()` again to continue.
- **pruning.** `pruneBatches({ olderThan })` deletes the staged rows of committed, rolled-back and stage-failed batches. It also deletes those of staging batches abandoned since. The change history stays, so rollback still works.

**State machine.** Every transition is one conditional `update … where id = ? and status in (…)`; a transition that changes no row is refused.

| From | To |
|---|---|
| `staging` | `staged` · `stage_failed` (terminal) |
| `staged` | `validating` → `validated` |
| `validated` · `failed` | `committing` → `committed` · `failed` (resumable) |
| `committed` · `failed` · `rollback_failed` (with rows committed) | `rolling_back` → `rolled_back` · `rollback_failed` |

The busy states (`validating`, `committing`, `rolling_back`) hold a lease (`locked_by`, `locked_at`), renewed in every chunk transaction. So a rollback while a commit runs is refused with `FCT_E129`, and a second commit of the same batch is refused with `FCT_E127`. Only a lease older than `lockMs` (default 10 min, its worker died) may be taken over.

**Ownership.** With `{ user }`, every method filters by `owner_id`, and another owner's batch is `FCT_E073`, like a missing one. Without `{ user }`, no check is made: authorization is then the app's job.

<!-- file: imports.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { Model, col, useDatabase } from '@factoria-js/orm'
import { createImportTables, createImports, defineImport } from '@factoria-js/reports'
import { schema } from '@factoria-js/validator'

class Product extends Model.define('products', { id: col.increments(), sku: col.string(40).unique(), name: col.string(80), price: col.integer() }) {}

const productImport = defineImport({
  name: 'products',
  target: Product,
  key: ['sku'],
  columns: schema.object({ sku: schema.string().min(1), name: schema.string().min(1), price: schema.coerceNumber().int().min(0) }),
})

test('stage, validate, commit, roll back', async () => {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  useDatabase(db)
  await db.rawQuery('create table products (id integer primary key autoincrement, sku text unique, name text, price integer)')
  await db.from('products').insert({ sku: 'A', name: 'Apple', price: 10 })
  await createImportTables(db)

  const imports = createImports({ database: () => db })
  const batch = await imports.run(productImport, { csv: 'sku,name,price\nA,Apple v2,12\nB,Banana,5\nC,Cherry,-1\n' }, { user: 'ana' })
  assert.deepEqual([batch.committed, batch.rejected, batch.owner], [2, 1, 'ana'])

  // Line 4 of the file: the header is line 1.
  const [rejected] = await Array.fromAsync(imports.rejectedRows(batch.id, { user: 'ana' }))
  assert.equal(rejected?.line, 4)
  await assert.rejects(() => imports.rollback(batch.id, { user: 'bo' }), { code: 'FCT_E073' })

  assert.deepEqual(await imports.rollback(batch.id, { user: 'ana' }), { restored: 1, deleted: 1 })
  assert.deepEqual((await db.from('products').get()).map((row) => [row.sku, row.price]), [['A', 10]])
  await db.close()
})
```

## 3. Filters

`defineFilters(ModelOrTable, { key: spec })` declares the keys a request may filter on. A spec is one of:
- `'column'`
- `{ column, op }`, where `op` is `eq`, `in`, `like`, `gte`, `lte`, `between` or `null`
- `{ relation: 'customer.company', column }`
- `{ apply: (query, value) => query }`

Every spec may carry a Standard Schema in `schema` that validates and coerces its value.

An `in` filter takes a list, and also one scalar (string, number, boolean or bigint): a single value builds the same SQL as a one-item list. Lists stay limited to 1000 values, and an object is refused with `FCT_E042`.

`applyFilters(query, filters, input, { dialect, scope? })` applies only declared keys:
- An unknown key throws `FCT_E128`, or is dropped with `unknown: 'ignore'`.
- Empty values (`''`, `null`, `[]`) are skipped.
- `like` is case-insensitive on every engine and treats `%` and `_` in the value literally.
- Relation filters are `EXISTS (…)` subqueries. They never join, so counts are never inflated, and soft-deleted rows of the related model do not match.
- **Row rules go in `scope`.** The scope is applied as ONE parenthesised group, and the filters are ANDed outside it, so `owner_id = me OR shared` is narrowed on both branches. A `query` that already has `where()` conditions is refused (`FCT_E082`): an `orWhere()` there could not be grouped any more, and filters would stop applying to one branch.

<!-- file: filters.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { applyFilters, defineFilters } from '@factoria-js/reports'

test('declared filters only', async () => {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  await db.rawQuery('create table tickets (id integer primary key, owner_id integer, shared integer, status text, priority integer, subject text)')
  await db.from('tickets').insert([
    { id: 1, owner_id: 1, shared: 0, status: 'open', priority: 3, subject: 'Login fails' },
    { id: 2, owner_id: 1, shared: 0, status: 'closed', priority: 1, subject: '50% off?' },
    { id: 3, owner_id: 2, shared: 1, status: 'open', priority: 5, subject: 'Shared' },
    { id: 4, owner_id: 2, shared: 0, status: 'open', priority: 5, subject: 'Not yours' },
  ])
  const filters = defineFilters({ table: 'tickets' }, { status: { column: 'status', op: 'in' }, minPriority: { column: 'priority', op: 'gte' }, subject: { column: 'subject', op: 'like' } })
  // "My tickets or shared ones": an OR, grouped by `scope`, so the filters narrow both branches.
  const scope = { dialect: db.dialect, scope: (query: ReturnType<typeof db.from>) => query.where('owner_id', 1).orWhere('shared', true) }

  const query = await applyFilters(db.from('tickets'), filters, { status: ['open'], minPriority: 2, subject: '' }, scope)
  assert.deepEqual((await query.get()).map((row) => row.id), [1, 3])
  const literal = await applyFilters(db.from('tickets'), filters, { subject: '50%' }, scope)
  assert.deepEqual((await literal.get()).map((row) => row.id), [2])
  await assert.rejects(() => applyFilters(db.from('tickets'), filters, { 'id; drop table tickets': 1 }, scope), { code: 'FCT_E128' })
  await db.close()
})
```

## 4. Datatable

`datatable({ query, dialect, scope?, countQuery?, filters?, filterInput? }, { columns, defaultOrder, maxLength, primaryKey, fastCount, prefetchIds }, request)` speaks the common server-side protocol: `draw`, `start`, `length`, `order[i][column|dir]`, `search[value]` and `columns[i][data]`. It answers with `{ draw, recordsTotal, recordsFiltered, data }`.

- **Declared columns only.** Only `orderable` columns may be ordered and only `searchable` ones are searched. Anything else is `FCT_E128`.
- **Paging.** `length` is capped at `maxLength` (default 100). The primary key is always appended to the order, so pages are stable.
- **Row rules go in `scope`.** The scope is applied as one group to the data query, both counts, `countQuery` and the prefetch query. Filters and search are ANDed outside it. `recordsTotal` counts the scoped rows, never the whole table. As with `applyFilters`, `query` and `countQuery` may join and select, but may not carry `where()` conditions themselves (`FCT_E082`).
- **`fastCount`.** Counts run on `countQuery`: the base table with the same scope, filters and EXISTS relation filters, without the joins that multiply rows.
- **`prefetchIds`.** Selects the page's primary keys first, then the rows `where id in (…)` from the scoped query. Both steps are built with the query builder; SQL text is never rewritten.
- **Request shapes.** `order[i].column` is a position (an integer or number) or a declared key (a non-integer string). `search` is the `{ value }` object or a plain string. A `columns[i].data` that is null or not a string means the declared key at position `i`. `columns[i].search.value` applies a case-insensitive contains filter per searchable column (non-empty filters on undeclared or non-searchable columns throw `FCT_E128`; empty search values are ignored).
- **Tiered cold/hot tables.** `tieredDatatable({ cold, hot, coldHas }, options, request)` queries `cold` first; when `cold` returns no rows and `coldHas(request)` returns `false`, it falls back to `hot`. The response adds `tier: 'cold' | 'hot'`.
- **LIKE helpers.** `likeCondition(dialect, column)` and `likeValue(text)` are exported for custom filters. `likeValue` wraps the text in `%…%` and escapes `%`, `_` and `!` with `!`, the escape character `likeCondition` declares (`escape '!'`), so they match literally.

<!-- file: datatable.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { datatable } from '@factoria-js/reports'

test('datatable protocol', async () => {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  await db.rawQuery('create table people (id integer primary key, tenant_id integer, name text, city text)')
  await db.from('people').insert([
    { id: 1, tenant_id: 1, name: 'Ann', city: 'Jakarta' },
    { id: 2, tenant_id: 1, name: 'Bo', city: 'Bandung' },
    { id: 3, tenant_id: 1, name: 'Cy', city: 'Jakarta' },
    { id: 4, tenant_id: 2, name: 'Di', city: 'Bandung' },
  ])

  const response = await datatable(
    { query: db.from('people'), scope: (query) => query.where('tenant_id', 1), dialect: db.dialect },
    { columns: { id: { orderable: true }, name: { searchable: true, orderable: true }, city: { orderable: true } }, maxLength: 2 },
    { draw: '4', start: '0', length: '10', order: [{ column: '2', dir: 'asc' }], search: { value: '' } },
  )
  assert.equal(response.draw, 4)
  assert.equal(response.recordsTotal, 3, 'the scoped rows, not the whole table')
  assert.deepEqual(response.data, [{ id: 2, name: 'Bo', city: 'Bandung' }, { id: 1, name: 'Ann', city: 'Jakarta' }])
  await db.close()
})
```

### Datatable over client SQL

`sqlDatatable(db, sql, { columns, searchable?, orderable?, maxLength? }, request)` answers the same DataTables protocol for a client SQL statement, and `lookupPage(db, sql, { search, order?, pageSize? }, { term?, page? })` answers a Select2 lookup. Both page through `pageClientSql` from `@factoria-js/database`: the statement becomes a derived table, names are validated and quoted, and every value is a bound parameter.

- **Declared columns only.** `columns` are the names the client may see. `searchable` and `orderable` default to `columns`. An order on a column that is not `orderable`, or a position out of range, is `FCT_E128`. A column name that is not a plain identifier is `FCT_E141`, from `pageClientSql`.
- **Request shapes.** `draw`, `start`, `length` and `search` are read as in `datatable`, and `length` is capped at `maxLength` (default 100). The response is `{ draw, recordsTotal, recordsFiltered, data }`.
- **No filters in this version.** Row rules and filters belong in the SQL statement itself. The statement must not carry its own `LIMIT`.
- **Select2.** `lookupPage` returns `{ results, more, total }`. `pageSize` defaults to 20 and is capped at 100. `page` below 1 or not an integer is page 1; `term` is trimmed, and an empty term searches nothing.

<!-- no-test -->
```ts
const response = await sqlDatatable(db, 'select id, name, city from people', { columns: ['id', 'name', 'city'], orderable: ['id', 'name'], searchable: ['name'] }, request)
const page = await lookupPage(db, 'select id, name from cities', { search: ['name'], order: 'name', pageSize: 20 }, { term: 'jak', page: 1 })
```

## 5. Datasets and widgets

`defineDataset({ name, model | table, dimensions, measures, filters?, scope?, maxLimit? })` declares what a widget may ask for:
- **Dimensions.** A column, optionally with date `grains` (`day`, `week`, `month`, `year`).
- **Measures.** A column with the allowed `aggregates` (`sum`, `count`, `avg`, `min`, `max`, `countDistinct`), or a `ratio` of two of them, divided after aggregation.
- **Unique output names.** Output columns are the dimension keys, `<measure>_<aggregate>` and the ratio keys. A declaration where two of them collide (a dimension named `amount_sum` next to measure `amount` with `sum`) is refused (`FCT_E082`).

`widgetQuery(dataset, { dimensions, measures, filters, sort, limit }, { db, ctx })` returns `{ columns, rows }`. `toKpi()` and `toSeries()` shape the result for a KPI card or a chart.

- **Declared names only.** Every dimension, grain, measure, aggregate, sort key and filter is checked against the declaration; anything else is `FCT_E128`. Lookups are own-property only, so `__proto__`, `constructor` or `toString` are unknown fields too, never a 500.
- **Limit.** Capped at `maxLimit`, default 1000.
- **Row-level security.** `scope(query, ctx)` is always applied, as one parenthesised group. Soft deletes and filters are ANDed outside it, so they narrow every branch of an `orWhere()` in the scope, and filters can never widen it.
- **Date grains.** Fixed templates per dialect: PostgreSQL `date_trunc` (sessions are UTC), MySQL/MariaDB `date_format`, SQLite `strftime`. Weeks start on Monday on every engine. Other dialects throw `FCT_E075`. The exported `grainSql()` refuses anything but the four grains (`FCT_E082`).
- **SQL construction.** The scoped, filtered rows come from the query builder as a derived table. Identifiers come from the declaration and are quoted, and values are bound.
- **`registerDataset(dataset)` / `getDataset(name)`.** An explicit registry; nothing is discovered from the file system.

<!-- file: widgets.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { defineDataset, toSeries, widgetQuery } from '@factoria-js/reports'

const sales = defineDataset<{ readonly tenantId: number }>({
  name: 'sales',
  table: 'sales',
  dimensions: { placedAt: { column: 'placed_at', grains: ['month'] } },
  measures: { amount: { column: 'amount', aggregates: ['sum'] }, cost: { column: 'cost', aggregates: ['sum'] }, margin: { ratio: [{ key: 'cost', aggregate: 'sum' }, { key: 'amount', aggregate: 'sum' }] } },
  scope: (query, ctx) => query.where('tenant_id', ctx.tenantId),
})

test('a monthly chart, scoped to the tenant', async () => {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  await db.rawQuery('create table sales (id integer primary key, tenant_id integer, amount integer, cost integer, placed_at text)')
  await db.from('sales').insert([
    { id: 1, tenant_id: 1, amount: 100, cost: 40, placed_at: '2026-01-10T00:00:00Z' },
    { id: 2, tenant_id: 1, amount: 50, cost: 10, placed_at: '2026-02-03T00:00:00Z' },
    { id: 3, tenant_id: 2, amount: 999, cost: 1, placed_at: '2026-02-04T00:00:00Z' },
  ])
  const result = await widgetQuery(sales, { dimensions: [{ key: 'placedAt', grain: 'month' }], measures: [{ key: 'amount', aggregate: 'sum' }, { key: 'margin', aggregate: 'sum' }] }, { db, ctx: { tenantId: 1 } })
  assert.deepEqual(toSeries(result).labels, ['2026-01-01', '2026-02-01'])
  assert.deepEqual(result.rows.map((row) => [row.amount_sum, row.margin]), [[100, 0.4], [50, 0.2]])
  await db.close()
})
```

### Writing split files without a tracked run

`writeSplitFiles(directory, columns, rows, options)` streams rows into local part files with the same split rules as `splitWriter()` in `createExports()`. Each part's SHA-256 is computed while it is written. Use it when the files do not go to a Disk, for example a nightly CSV on a worker.

- **Rotation.** A part rotates before a row when it already holds rows and either `maxRows` is reached, or its bytes plus that row plus the writer's footer would exceed `maxBytes`. The header starts every part when `repeatHeader` is true (the default).
- **Naming.** Parts are `<prefix>_part001.<ext>`, `<prefix>_part002.<ext>`, … With `naming: 'single-when-one'` (the default), a lone part is `<prefix>.<ext>`. With `naming: 'numbered'`, it is numbered too.
- **Rows.** Object rows are read by `column.key`, array rows by position. Zero rows write no file and return `parts: []`.
- **Errors and abort.** Any error, and an abort via `signal`, deletes every part this call wrote and rejects. An abort rejects with `signal.reason`, as `createExports()` does.
- **Refused.** Sink-based writers (`writer.open`) and an invalid `filenamePrefix`, `maxRows`, `maxBytes` or `naming` are refused with FCT_E082.

<!-- no-test -->
```ts
// Semicolon-separated CSV, 50 000 rows per part: orders-part001.csv, orders-part002.csv, …
import { csvWriter, writeSplitFiles } from '@factoria-js/reports'

const result = await writeSplitFiles('/var/exports/orders', ['id', 'total'], orderRows(), {
  writer: csvWriter({ delimiter: ';' }),
  filenamePrefix: 'orders',
  maxRows: 50_000,
})
for (const part of result.parts) console.log(part.filename, part.rows, part.sha256)
```

`csvWriter({ formatValue })` renders a value before it is quoted, for example a `Temporal` value in your own format. It is called for data values only, never for header labels, and receives the value's column:

<!-- no-test -->
```ts
// Dates as DD/MM/YYYY; every other value is written as before.
const writer = csvWriter({
  formatValue: (value) => (value instanceof Temporal.PlainDate ? `${value.day}/${value.month}/${value.year}` : value),
})
```

## Limits

- **Joins in the datatable query.** The datatable query may join and select joined columns by name (the builder's `select()` takes identifiers, not `as` aliases). Declare the joined column as `column: 'table.column'` and read it by its column name.
- **Dataset scopes.** A scope adds `where` conditions; it runs inside one group on the base table. The widget aggregates only the base table's columns.
- **Upsert count.** On MySQL/MariaDB, `upsert()` reports 2 affected rows for an updated row. Imports count rows, not affected rows.
- **Rollback scope.** Rollback compares and restores the target table's own row. Changes that triggers or cascades made in other tables are not tracked.
- **Cross-process progress.** `exportEvents` sees another process's progress only by polling the run row every `pollMs`, so intermediate row counts arrive at that rate; the terminal state always arrives.

## Public entry point

`packages/reports/src/index.ts`

```ts
/** Public API of `@factoria-js/reports`. */
export type * from './contracts.ts'
export { datatable, tieredDatatable } from './datatable.ts'
export type { DatatableSource, TieredDatatableResponse, TieredDatatableSource } from './datatable.ts'
export { lookupPage, sqlDatatable } from './sql-datatable.ts'
export type { LookupPage, LookupPageOptions, LookupRequest, SqlDatatableOptions } from './sql-datatable.ts'
export { clearDatasets, defineDataset, getDataset, grainSql, measureKey, registerDataset, toKpi, toSeries, widgetQuery } from './datasets.ts'
export type { WidgetOptions } from './datasets.ts'
export { createExportTables, createExports, defineExport, EXPORT_RUNS_TABLE, exportEvents } from './exports.ts'
export type { DownloadOptions, ExportEventsOptions, ExportJobPayload, Exports, ExportsOptions, RequestExportOptions, RunOwner, WaitExportOptions } from './exports.ts'
export { applyFilters, defineFilters, parseFilters } from './filters.ts'
export { createImportTables, createImports, defineImport, IMPORT_TABLES } from './imports.ts'
export type { Imports, ImportsOptions } from './imports.ts'
export { reportsIdempotencyMigration, reportsMigration, reportsStageMigration } from './migration.ts'
export { parseCsv } from './sources.ts'
export { likeCondition, likeValue } from './util.ts'
export { csvField, csvWriter, ndjsonWriter, splitWriter } from './writers.ts'
export type { CsvFieldOptions, CsvInjectionGuard, CsvWriterOptions, SplitWriterOptions } from './writers.ts'
export { writeSplitFiles } from './split-files.ts'
export type { SplitFilePart, SplitFilesNaming, SplitFilesOptions, SplitFilesResult, SplitFilesRow } from './split-files.ts'
```
