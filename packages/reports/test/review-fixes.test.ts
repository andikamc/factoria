/**
 * Regression tests for the 1.2.0 security review of @factoria-js/reports (one test per finding).
 * Each test failed on the code before its fix; see the README "Review fixes" notes.
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, readdirSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, postgresDialect, sqlite } from '@factoria-js/database'
import type { DatabaseManager, QueryBuilder, Row } from '@factoria-js/database'
import { Model, col, useDatabase } from '@factoria-js/orm'
import { createQueue, createQueueTables, databaseQueueDriver } from '@factoria-js/queue'
import { local } from '@factoria-js/storage'
import type { LocalDisk } from '@factoria-js/storage'
import { schema } from '@factoria-js/validator'
import {
  applyFilters,
  createExportTables,
  createExports,
  createImportTables,
  createImports,
  csvField,
  datatable,
  defineDataset,
  defineExport,
  defineFilters,
  defineImport,
  exportEvents,
  grainSql,
  parseCsv,
  toKpi,
  toSeries,
  widgetQuery,
} from '../src/index.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected
const anyParams = schema.object({}).passthrough()

class Doc extends Model.define(
  'docs',
  { id: col.increments(), ownerId: col.integer(), shared: col.boolean(), status: col.string(10), title: col.string(40), amount: col.integer(), deletedAt: col.timestamp().nullable() },
  { softDeletes: true },
) {}

class Item extends Model.define('items', { id: col.increments(), sku: col.string(40).unique(), name: col.string(80), price: col.integer() }) {}

const items = defineImport({
  name: 'items',
  target: Item,
  key: ['sku'],
  chunkSize: 2,
  columns: schema.object({ sku: schema.string().min(1), name: schema.string(), price: schema.coerceNumber().int() }),
})

const mineOrShared = (query: QueryBuilder): QueryBuilder => query.where('owner_id', 1).orWhere('shared', true)
const expiresOf = (url: string): number => Number(new URL(url, 'https://x').searchParams.get('expires')) - Math.floor(Date.now() / 1000)

async function* diesAfter600(): AsyncGenerator<Record<string, unknown>> {
  for (let index = 0; index < 600; index++) yield { sku: `S${index}`, name: 'x', price: index }
  throw new Error('upload reset')
}

async function* invalidUtf8(): AsyncGenerator<Uint8Array> {
  yield new Uint8Array([0x61, 0xff, 0x0a])
}

const csvOf = (prefix: string, count: number): string => `sku,name,price\n${Array.from({ length: count }, (_, index) => `${prefix}${index},n${index},${index}`).join('\n')}\n`

describe('@factoria-js/reports review fixes [sqlite]', () => {
  let db: DatabaseManager
  let root: string
  let disk: LocalDisk

  beforeEach(async () => {
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    useDatabase(db)
    await db.rawQuery('create table docs (id integer primary key, owner_id integer, shared integer, status text, title text, amount integer, deleted_at text)')
    await db.from('docs').insert([
      { id: 1, owner_id: 1, shared: 0, status: 'paid', title: 'mine', amount: 10, deleted_at: null },
      { id: 2, owner_id: 1, shared: 0, status: 'void', title: 'gone', amount: 1000, deleted_at: '2026-01-01T00:00:00Z' },
      { id: 3, owner_id: 2, shared: 1, status: 'void', title: 'shared', amount: 5, deleted_at: null },
      { id: 4, owner_id: 2, shared: 0, status: 'paid', title: 'secret', amount: 7, deleted_at: null },
    ])
    await db.rawQuery('create table items (id integer primary key autoincrement, sku text unique, name text, price integer)')
    await createExportTables(db)
    await createImportTables(db)
    root = mkdtempSync(join(tmpdir(), 'fct-review-fixes-'))
    disk = local({ root, signingKey: 'k' })
  })
  afterEach(async () => {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  // ── B1: OR-shaped scopes ─────────────────────────────────────────────────────

  const docs = defineDataset<{ readonly user: number }>({
    name: 'docs',
    model: Doc,
    dimensions: { status: { column: 'status' } },
    measures: { amount: { column: 'amount', aggregates: ['sum'] } },
    filters: { status: 'status' },
    scope: (query, ctx) => query.where('owner_id', ctx.user).orWhere('shared', true),
  })

  it('B1 widget, KPI and series: an OR scope keeps soft deletes and filters on every branch', async () => {
    const total = await widgetQuery(docs, { measures: [{ key: 'amount', aggregate: 'sum' }] }, { db, ctx: { user: 1 } })
    assert.equal(toKpi(total), 15, 'own live row (10) + shared row (5); the soft-deleted 1000 must not count')
    const paid = await widgetQuery(docs, { measures: [{ key: 'amount', aggregate: 'sum' }], filters: { status: 'paid' } }, { db, ctx: { user: 1 } })
    assert.equal(toKpi(paid), 10)
    const series = toSeries(await widgetQuery(docs, { dimensions: [{ key: 'status' }], measures: [{ key: 'amount', aggregate: 'sum' }] }, { db, ctx: { user: 1 } }))
    assert.deepEqual(series.labels, ['paid', 'void'])
    assert.deepEqual(series.series[0]!.data, [10, 5])
  })

  it('B1 applyFilters narrows every branch of an OR scope; conditions on the base query are refused', async () => {
    const filters = defineFilters({ table: 'docs' }, { status: 'status' })
    // Ungrouped, `owner_id = 1 or shared and status = 'void'` returns the owner's paid row 1 too.
    const query = await applyFilters(db.from('docs'), filters, { status: 'void' }, { dialect: db.dialect, scope: mineOrShared })
    assert.deepEqual((await query.get()).map((row) => row.id), [2, 3])
    await assert.rejects(() => applyFilters(mineOrShared(db.from('docs')), filters, { status: 'void' }, { dialect: db.dialect }), code('FCT_E082'))
  })

  it('B1 datatable data, counts, fastCount and prefetchIds narrow every branch of an OR scope', async () => {
    const filters = defineFilters({ table: 'docs' }, { status: 'status' })
    const columns = { id: { orderable: true }, title: { searchable: true } }
    for (const options of [{ columns }, { columns, prefetchIds: true }, { columns, fastCount: true }]) {
      const response = await datatable({ query: db.from('docs'), countQuery: db.from('docs'), scope: mineOrShared, dialect: db.dialect, filters, filterInput: { status: 'void' } }, options, { draw: 1, search: { value: 'shared' } })
      assert.deepEqual(response.data.map((row) => (row as { id: number }).id), [3], JSON.stringify(options))
      assert.equal(response.recordsFiltered, 1, JSON.stringify(options))
      assert.equal(response.recordsTotal, 3, `${JSON.stringify(options)}: recordsTotal counts the scoped rows`)
    }
    await assert.rejects(() => datatable({ query: mineOrShared(db.from('docs')), dialect: db.dialect }, { columns }, { draw: 1 }), code('FCT_E082'))
  })

  // ── B2, S3, S4, S5: exports ──────────────────────────────────────────────────

  const rows = defineExport({ name: 'rows', params: anyParams, columns: ['id'], query: (_params, ctx) => ctx.db.from('docs').orderBy('id') })

  it('B2 find, downloadUrl and exportEvents are owner-checked; a mismatch looks like not found', async () => {
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    const run = await exports.request(rows, {}, { user: 'alice' })
    assert.equal((await exports.find(run.id, { user: 'alice' }))?.status, 'done')
    assert.equal(await exports.find(run.id, { user: 'bob' }), undefined)
    await assert.rejects(() => exports.downloadUrl(run.id, { user: 'bob' }), code('FCT_E073'))
    await assert.doesNotReject(() => exports.downloadUrl(run.id, { user: 'alice' }))
    const events = exportEvents(exports, run.id, { user: 'bob' })({ signal: AbortSignal.timeout(2000) })
    await assert.rejects(async () => {
      for await (const event of events) assert.fail(`bob must not see alice's run (${event.data.status})`)
    }, code('FCT_E073'))
    assert.equal((await exports.list({ user: 'bob' })).length, 0)
    assert.equal((await exports.list({ user: 'alice' })).length, 1)
    assert.equal((await exports.findAny(run.id))?.user, 'alice', 'the named admin escape')
  })

  it('B2 FCT_E126 does not expose another run id', async () => {
    await createQueueTables(db)
    const exports = createExports({ database: () => db, queue: createQueue({ driver: databaseQueueDriver({ database: () => db }) }), disks: { local: disk } })
    await exports.request(rows, {}, { user: 'alice' })
    await assert.rejects(() => exports.request(rows, {}, { user: 'alice' }), (error: unknown) => code('FCT_E126')(error) && !('runId' in (error as { meta: object }).meta))
  })

  it('S3 download URL lifetime: default 15 min, capped at 7 days, never past the run expiry', async () => {
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    const run = await exports.request(rows, {}, { user: 'a' })
    const fallback = expiresOf(await exports.downloadUrl(run.id, { user: 'a' }))
    assert.ok(fallback > 890 && fallback <= 900, `default ${fallback}`)
    await assert.rejects(() => exports.downloadUrl(run.id, { user: 'a', expiresInSeconds: 8 * 24 * 3600 }), code('FCT_E042'))
    // retainMs default 24 h: a 2-day link is clamped to the run's expiry.
    const clamped = expiresOf(await exports.downloadUrl(run.id, { user: 'a', expiresInSeconds: 2 * 24 * 3600 }))
    assert.ok(clamped <= 24 * 3600 && clamped > 24 * 3600 - 60, `clamped ${clamped}`)
  })

  it('S4 exportEvents ends at the terminal state when the worker is another process, and has a timeout', async () => {
    await createQueueTables(db)
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => db }) })
    const here = createExports({ database: () => db, queue, disks: { local: disk } })
    const run = await here.request(rows, {}, { user: 'a' })
    const statuses: string[] = []
    const reading = (async () => {
      for await (const event of exportEvents(here, run.id, { user: 'a', pollMs: 20, timeoutMs: 5000 })({ signal: new AbortController().signal })) statuses.push(event.data.status)
    })()
    // A worker in another process: its own exports instance and queue, same database.
    const elsewhere = createExports({ database: () => db, queue: createQueue({ driver: databaseQueueDriver({ database: () => db }) }), disks: { local: disk } })
    elsewhere.register(rows as never)
    const workerQueue = createQueue({ driver: databaseQueueDriver({ database: () => db }) })
    workerQueue.register(elsewhere.job as never)
    await workerQueue.work({ queue: 'exports', once: true })
    const ended = await Promise.race([reading.then(() => 'ended'), new Promise((resolve) => setTimeout(() => resolve('hung'), 2000))])
    assert.equal(ended, 'ended')
    assert.equal(statuses.at(-1), 'done')

    const stuck = await here.request(defineExport({ name: 'never', params: anyParams, columns: ['id'], query: (_p, ctx) => ctx.db.from('docs') }), {}, { user: 'b' })
    const started = Date.now()
    await assert.rejects(async () => {
      for await (const event of exportEvents(here, stuck.id, { user: 'b', pollMs: 20, timeoutMs: 200 })({ signal: new AbortController().signal })) assert.equal(event.data.status, 'queued', 'queued forever: no worker runs it')
    }, code('FCT_E073'))
    assert.ok(Date.now() - started < 2000)
  })

  it('S5 defineExport requires a params schema; params must be a bounded plain JSON object', async () => {
    // Without a schema (a JavaScript caller, or a cast) the definition is refused at runtime too.
    const withoutSchema = { name: 'np', columns: ['id'], query: (_p: unknown, ctx: { readonly db: DatabaseManager }) => ctx.db.from('docs') }
    assert.throws(() => defineExport(withoutSchema as never), code('FCT_E082'))
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    await assert.rejects(() => exports.request(rows, JSON.parse('{"__proto__":{"x":1}}'), { user: 'a' }), code('FCT_E042'))
    await assert.rejects(() => exports.request(rows, { blob: 'x'.repeat(70_000) }, { user: 'a' }), code('FCT_E042'))
    await assert.rejects(() => exports.request(rows, [1, 2] as never, { user: 'a' }), code('FCT_E042'))
  })

  // ── S2: heartbeat ────────────────────────────────────────────────────────────

  it('S2 a slow but alive run in another process is not swept; a swept run cleans its output', async () => {
    await createQueueTables(db)
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => db }) })
    const slow = defineExport({
      name: 'slow',
      params: anyParams,
      columns: ['n'],
      query: () => ({
        async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
          // No row for longer than staleMs: only a time-based heartbeat keeps the run alive.
          await new Promise((resolve) => setTimeout(resolve, 400))
          yield { n: 1 }
        },
      }),
    })
    const worker = createExports({ database: () => db, queue, disks: { local: disk }, heartbeatMs: 50 })
    const run = await worker.request(slow, {}, { user: 'a' })
    const sweeper = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk }, heartbeatMs: 50, staleMs: 200 })
    const working = queue.work({ queue: 'exports', once: true })
    let swept = 0
    for (let tick = 0; tick < 5; tick++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      swept += await sweeper.sweepStale()
    }
    await working
    assert.equal(swept, 0)
    assert.equal((await worker.find(run.id, { user: 'a' }))!.status, 'done')

    // A run swept while it was uploading leaves no orphan file behind: this disk lets the sweeper end the
    // run between the upload claim and the final update, exactly the window the review found.
    const sweptDuringUpload: LocalDisk = {
      ...disk,
      putFile: async (path, file, putOptions) => {
        await db.from('export_runs').where('status', 'running').update({ status: 'failed', active_key: null, error: 'swept (simulated)' })
        await disk.putFile(path, file, putOptions)
      },
    }
    const uploader = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: sweptDuringUpload } })
    const victim = await uploader.request(defineExport({ name: 'victim', params: anyParams, columns: ['n'], query: () => [{ n: 1 }] as never }), {}, { user: 'b' })
    assert.equal(victim.status, 'failed')
    const leftovers = readdirSync(join(root, 'exports'), { recursive: true }).filter((name) => String(name).includes(victim.id))
    assert.deepEqual(leftovers, [], 'the swept run\'s file is deleted')
  })

  // ── S10: prune ───────────────────────────────────────────────────────────────

  it('S10 prune deletes expired export rows and files, and staged rows of finished batches', async () => {
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    const run = await exports.request(rows, {}, { user: 'a' })
    const later = Temporal.Now.instant().add({ hours: 24 * 40 })
    await exports.pruneExpired(later)
    await exports.pruneExpired(later)
    assert.equal(await db.from('export_runs').where('id', run.id).count(), 0, 'expired rows are deleted after the grace period')

    const imports = createImports({ database: () => db })
    const batch = await imports.run(items, { csv: csvOf('P', 3) })
    const pruned = await imports.pruneBatches({ olderThan: Temporal.Now.instant().add({ hours: 1 }) })
    assert.equal(pruned.rows, 3)
    assert.equal(await db.from('import_batch_rows').where('batch_id', batch.id).count(), 0)
    assert.equal(await db.from('import_row_changes').where('batch_id', batch.id).count(), 3, 'change history stays until rollback is no longer wanted')
  })

  // ── B3, S9: import state machine and ownership ───────────────────────────────

  it('B3 rollback during a commit is refused (FCT_E129); the commit finishes consistently', async () => {
    let refusal: unknown
    const imports = createImports({
      database: () => db,
      onProgress: async ({ committed }) => {
        if (committed === 2) refusal = await imports.rollback(batch.id).then(() => 'allowed', (error: unknown) => error)
      },
    })
    const batch = await imports.stage(items, { csv: csvOf('L', 6) })
    await imports.validate(batch.id)
    const done = await imports.commit(batch.id)
    assert.ok(code('FCT_E129')(refusal), `rollback mid-commit: ${String(refusal)}`)
    assert.deepEqual([done.status, done.committed], ['committed', 6])
    assert.equal(await db.from('items').count(), 6)
    assert.deepEqual(await imports.rollback(batch.id), { restored: 0, deleted: 6 })
  })

  it('B3 a batch whose staging failed cannot be validated or committed (FCT_E127)', async () => {
    const imports = createImports({ database: () => db })
    const error = await imports.stage(items, { rows: diesAfter600() }).then(() => undefined, (failure: unknown) => failure)
    const batchId = (error as { meta: { batchId: string } }).meta.batchId
    await assert.rejects(() => imports.validate(batchId), code('FCT_E127'))
    await assert.rejects(() => imports.commit(batchId), code('FCT_E127'))
    assert.equal(await db.from('items').count(), 0)
  })

  it('B3 rollback of a failed commit with nothing committed is refused and leaves it resumable', async () => {
    let first = true
    const imports = createImports({
      database: () => db,
      // The first chunk "crashes" before anything is committed: the batch ends failed with 0 rows written.
      beforeChunk: () => {
        if (first) {
          first = false
          throw new Error('worker killed (simulated)')
        }
      },
    })
    const batch = await imports.stage(items, { csv: csvOf('F', 2) })
    await imports.validate(batch.id)
    // The pre-fix code accepted this: rollback of a validated (never committed) batch marked it rolled_back.
    await assert.rejects(() => imports.rollback(batch.id), code('FCT_E129'))
    await assert.rejects(() => imports.commit(batch.id), code('FCT_E127'))
    assert.equal((await imports.find(batch.id))!.status, 'failed')
    await assert.rejects(() => imports.rollback(batch.id), code('FCT_E129'))
    assert.equal((await imports.commit(batch.id)).committed, 2, 'still resumable after the refused rollback')
  })

  it('S9 batches record their owner; find, commit, rollback and rejectedRows filter by it', async () => {
    const imports = createImports({ database: () => db })
    const batch = await imports.stage(items, { csv: 'sku,name,price\nA,n,1\nB,n,x\n' }, { user: 'alice' })
    assert.equal((await imports.find(batch.id, { user: 'alice' }))?.owner, 'alice')
    assert.equal(await imports.find(batch.id, { user: 'bob' }), undefined)
    await assert.rejects(() => imports.validate(batch.id, { user: 'bob' }), code('FCT_E073'))
    await assert.rejects(() => imports.commit(batch.id, { user: 'bob' }), code('FCT_E073'))
    await imports.commit(batch.id, { user: 'alice' })
    await assert.rejects(() => imports.rollback(batch.id, { user: 'bob' }), code('FCT_E073'))
    await assert.rejects(async () => {
      for await (const row of imports.rejectedRows(batch.id, { user: 'bob' })) assert.fail(`bob must not read alice's rows (line ${row.line})`)
    }, code('FCT_E073'))
    assert.equal((await Array.fromAsync(imports.rejectedRows(batch.id, { user: 'alice' }))).length, 1)
  })

  // ── S6, S7, S8: datasets ─────────────────────────────────────────────────────

  it('S6 a dimension key colliding with a measure output is refused at definition time', () => {
    assert.throws(
      () => defineDataset({ name: 'clash', table: 'docs', dimensions: { amount_sum: { column: 'amount' } }, measures: { amount: { column: 'amount', aggregates: ['sum'] } } }),
      code('FCT_E082'),
    )
  })

  it('S7 prototype keys from a request are unknown fields (FCT_E128), never a 500', async () => {
    for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      await assert.rejects(() => widgetQuery(docs, { dimensions: [{ key }], measures: [{ key: 'amount', aggregate: 'sum' }] }, { db, ctx: { user: 1 } }), code('FCT_E128'), `dimension ${key}`)
      await assert.rejects(() => widgetQuery(docs, { measures: [{ key, aggregate: 'sum' }] }, { db, ctx: { user: 1 } }), code('FCT_E128'), `measure ${key}`)
    }
  })

  it('S8 grainSql refuses anything but the four grains', () => {
    assert.throws(() => grainSql(postgresDialect, '"t"."at"', "day', now()) || (select 1) || date_trunc('day" as never), code('FCT_E082'))
    assert.match(grainSql(postgresDialect, '"t"."at"', 'week'), /date_trunc\('week'/)
  })

  // ── S10, N1, N2, N4: parser and writer ───────────────────────────────────────

  it('S10 a CSV line is bounded in fields and bytes', async () => {
    await assert.rejects(async () => Array.fromAsync(parseCsv('a,'.repeat(20_001) + '\n')), code('FCT_E127'))
    await assert.rejects(async () => Array.fromAsync(parseCsv('a,b\n' + 'x'.repeat(1001) + ',y\n', { maxFieldBytes: 1000 })), code('FCT_E127'))
    assert.equal((await Array.fromAsync(parseCsv('a,b,c\n', { maxFields: 3 })))[0]!.length, 3)
  })

  it('N1 the formula guard also covers a trigger after leading space, NBSP, tab or CR', () => {
    for (const value of [' =1', '\u00a0=1', '\t=1', '\r=1', '  +1', '\u00a0@x']) assert.match(csvField(value), /^"?'/, JSON.stringify(value))
    assert.equal(csvField(' plain'), '" plain"')
    assert.equal(csvField(-3), '-3')
  })

  it('N2 malformed quoting is an error with the line number, not silent acceptance', async () => {
    await assert.rejects(async () => Array.fromAsync(parseCsv('a,b\n"x"y,z\n')), (error: unknown) => code('FCT_E127')(error) && /line 2/.test((error as Error).message))
    await assert.rejects(async () => Array.fromAsync(parseCsv('a,b\nx"y",z\n')), code('FCT_E127'))
  })

  it('N4 invalid UTF-8 is FCT_E127', async () => {
    await assert.rejects(async () => Array.fromAsync(parseCsv(invalidUtf8())), code('FCT_E127'))
  })
})
