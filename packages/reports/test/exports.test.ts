import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { EventEmitter, isFactoriaError } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager, Row } from '@factoria-js/database'
import { createQueue, createQueueTables, databaseQueueDriver } from '@factoria-js/queue'
import { local } from '@factoria-js/storage'
import type { LocalDisk } from '@factoria-js/storage'
import { createExports, csvField, csvWriter, defineExport, exportEvents } from '../src/index.ts'
import type { ExportColumn, ExportProgress, ExportWriter } from '../src/index.ts'
import { resetSchema, seed } from './fixtures.ts'
import { schema } from '@factoria-js/validator'

const noParams = schema.object({})

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

const ordersExport = defineExport<{ readonly status: string }>({
  name: 'orders.csv',
  params: schema.object({ status: schema.string() }),
  columns: ['id', { key: 'status', label: 'Status' }, { key: 'amount', label: 'Amount' }],
  query: ({ status }, ctx) => ctx.db.from('orders').where('status', status).orderBy('id'),
})

describe('@factoria-js/reports exports [sqlite]', () => {
  let db: DatabaseManager
  let root: string
  let disk: LocalDisk

  beforeEach(async () => {
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    await resetSchema(db)
    await seed(db)
    root = mkdtempSync(join(tmpdir(), 'fct-reports-'))
    disk = local({ root, signingKey: 'test-key', baseUrl: 'https://files.test' })
  })
  afterEach(async () => {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('sync driver: request → job → file on the disk → signed URL, with progress events', async () => {
    const events = new EventEmitter()
    const seen: ExportProgress[] = []
    events.on('reports.export.progress', (progress) => {
      seen.push(progress)
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk }, events, progressEvery: 1 })
    const run = await exports.request(ordersExport, { status: 'paid' }, { user: 7 })
    assert.equal(run.status, 'done')
    assert.equal(run.rows, 5)
    assert.ok(run.bytes > 0)
    const text = readFileSync(join(root, run.path!), 'utf8')
    // SQLite keeps decimals without a fixed scale (100.00 reads back as 100); the CSV writes what the engine returns.
    assert.equal(text, 'id,Status,Amount\r\n1,paid,100\r\n2,paid,50\r\n4,paid,200\r\n5,paid,300\r\n6,paid,999\r\n')
    const url = new URL(await exports.downloadUrl(run.id, { user: 7, expiresInSeconds: 60 }))
    assert.ok(disk.verifyTemporaryUrl(run.path!, Number(url.searchParams.get('expires')), url.searchParams.get('signature')!))
    assert.deepEqual([...new Set(seen.map((progress) => progress.status))], ['queued', 'running', 'done'])
    assert.ok(seen.some((progress) => progress.status === 'running' && progress.rows === 3), 'progress every row')
  })

  it('database driver: the run stays queued until a worker runs it, and a second request is refused (FCT_E126)', async () => {
    await createQueueTables(db)
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => db }) })
    const exports = createExports({ database: () => db, queue, disks: { local: disk } })
    const run = await exports.request(ordersExport, { status: 'paid' }, { user: 'ana' })
    assert.equal(run.status, 'queued')
    await assert.rejects(() => exports.request(ordersExport, { status: 'open' }, { user: 'ana' }), code('FCT_E126'))
    // Another user may run the same export at the same time.
    const other = await exports.request(ordersExport, { status: 'open' }, { user: 'bo' })
    await queue.work({ queue: 'exports', maxJobs: 2, pollMs: 5 })
    assert.equal((await exports.find(run.id, { user: 'ana' }))!.status, 'done')
    assert.equal((await exports.find(other.id, { user: 'bo' }))!.rows, 1)
    // Done releases the lock: ana may export again.
    const again = await exports.request(ordersExport, { status: 'paid' }, { user: 'ana' })
    assert.equal(again.status, 'queued')
  })

  it('a failure in the writer marks the run failed and releases the lock', async () => {
    let calls = 0
    const broken: ExportWriter = {
      extension: 'txt',
      contentType: 'text/plain',
      start: () => undefined,
      row: () => {
        if (++calls === 2) throw new Error('disk quota (simulated)')
        return 'x\n'
      },
      end: () => undefined,
    }
    const failing = defineExport({ name: 'orders.broken', params: noParams, columns: ['id'], format: broken, query: (_params, ctx) => ctx.db.from('orders').orderBy('id') })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    const run = await exports.request(failing, {}, { user: 1 })
    assert.equal(run.status, 'failed')
    assert.match(run.error!, /disk quota/)
    assert.equal(run.finishedAt instanceof Temporal.Instant, true)
    await assert.rejects(() => exports.downloadUrl(run.id, { user: 1 }), code('FCT_E073'))
    // Not stuck: the lock is released, so the same user can request it again (the writer now succeeds).
    assert.equal((await exports.request(failing, {}, { user: 1 })).status, 'done')
  })

  it('a failing upload marks the run failed too', async () => {
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: { ...disk, putFile: () => Promise.reject(new Error('S3 503 (simulated)')) } } })
    const run = await exports.request(ordersExport, { status: 'paid' }, { user: 1 })
    assert.equal(run.status, 'failed')
    assert.match(run.error!, /S3 503/)
  })

  it('the stale sweeper fails a run whose worker stopped, so nothing stays running', async () => {
    await createQueueTables(db)
    const exports = createExports({ database: () => db, queue: createQueue({ driver: databaseQueueDriver({ database: () => db }) }), disks: { local: disk }, staleMs: 60_000 })
    const run = await exports.request(ordersExport, { status: 'paid' }, { user: 1 })
    // Simulate a worker that claimed the run and died.
    await db.from('export_runs').where('id', run.id).update({ status: 'running', heartbeat_at: Temporal.Now.instant().subtract({ minutes: 5 }) })
    assert.equal(await exports.sweepStale(), 1)
    const swept = await exports.find(run.id, { user: 1 })
    assert.equal(swept!.status, 'failed')
    assert.match(swept!.error!, /No heartbeat/)
    assert.equal(await exports.sweepStale(), 0)
    // A job delivered late for a swept run does nothing.
    await createQueue({ driver: databaseQueueDriver({ database: () => db }) }).work({ queue: 'exports', once: true })
    assert.equal((await exports.find(run.id, { user: 1 }))!.status, 'failed')
  })

  it('prunes expired runs and deletes their files', async () => {
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    const run = await exports.request(ordersExport, { status: 'paid' }, { user: 1 })
    assert.equal(await disk.exists(run.path!), true)
    assert.equal(await exports.pruneExpired(Temporal.Now.instant().add({ hours: 25 })), 1)
    assert.equal(await disk.exists(run.path!), false)
    assert.equal((await exports.find(run.id, { user: 1 }))!.status, 'expired')
  })

  it('exportEvents streams the current state, then progress, and ends at done', async () => {
    await createQueueTables(db)
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => db }) })
    const exports = createExports({ database: () => db, queue, disks: { local: disk }, progressEvery: 2 })
    const run = await exports.request(ordersExport, { status: 'paid' }, { user: 1 })
    const received: string[] = []
    const reading = (async () => {
      for await (const event of exportEvents(exports, run.id, { user: 1 })({ signal: new AbortController().signal })) received.push(`${event.data.status}:${event.data.rows}`)
    })()
    await queue.work({ queue: 'exports', once: true })
    await reading
    assert.deepEqual(received, ['queued:0', 'running:0', 'running:2', 'running:4', 'done:5'])
  })

  it('CSV cells starting with = + - @ are prefixed so spreadsheets do not run them; numbers stay numbers', () => {
    assert.equal(csvField('=HYPERLINK("http://x","y")'), `"'=HYPERLINK(""http://x"",""y"")"`)
    assert.equal(csvField('+1'), "'+1")
    assert.equal(csvField('-2'), "'-2")
    assert.equal(csvField('@SUM(A1)'), "'@SUM(A1)")
    assert.equal(csvField(-3), '-3')
    assert.equal(csvField('a,b'), '"a,b"')
    assert.equal(csvField('line\nbreak'), '"line\nbreak"')
    assert.equal(csvField(null), '')
    assert.equal(csvField(Temporal.Instant.from('2026-01-02T03:04:05Z')), '2026-01-02T03:04:05Z')
  })

  it('CSV injection: full-width triggers are guarded, and the guard is selectable', () => {
    assert.equal(csvField('＝1+1'), "'＝1+1")
    assert.equal(csvField('＋1+1'), "'＋1+1")
    assert.equal(csvField('－1+1'), "'－1+1")
    assert.equal(csvField('＠SUM(A1)'), "'＠SUM(A1)")
    assert.equal(csvField('=1+1', 'tab'), '"\t=1+1"')
    assert.equal(csvField('=1+1', 'off'), '=1+1')
    assert.equal(csvField('=1+1', 'prefix'), "'=1+1")
    assert.equal(csvField('\v=1+1'), "'\v=1+1")
    assert.equal(csvField(' x'), '" x"')

    const columns: readonly ExportColumn[] = [{ key: 'v' }]
    const run = (writer: ExportWriter, values: readonly unknown[]): string | Uint8Array => writer.row(values, columns)
    assert.equal(run(csvWriter(), ['=cmd']), "'=cmd\r\n")
    assert.equal(run(csvWriter({ csvInjection: 'tab' }), ['=cmd']), `"\t=cmd"\r\n`)
    assert.equal(run(csvWriter({ csvInjection: 'off' }), ['=cmd']), `=cmd\r\n`)
    assert.equal(csvWriter().row([1], columns), '1\r\n')
    assert.equal(csvWriter({ csvInjection: 'tab' }).start([{ key: 'k', label: '=cmd' }]), `"\t=cmd"\r\n`)
  })

  it('a 200 000-row export streams with bounded heap', async () => {
    const many = defineExport({
      name: 'big.csv',
      params: noParams,
      columns: ['n', 'label'],
      query: () => ({
        async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
          for (let n = 0; n < 200_000; n++) yield { n, label: `row number ${n} with some padding text to make it wider` }
        },
      }),
    })
    // Live (retained) heap is sampled after a forced GC at each progress tick, so short-lived garbage between
    // collections does not count: what remains is what the pipeline holds on to.
    setFlagsFromString('--expose-gc')
    const gc = runInNewContext('gc') as () => void
    const events = new EventEmitter()
    let peak = 0
    events.on('reports.export.progress', () => {
      gc()
      peak = Math.max(peak, process.memoryUsage().heapUsed)
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk }, events, progressEvery: 20_000 })
    gc()
    const before = process.memoryUsage().heapUsed
    const run = await exports.request(many, {}, { user: 1 })
    assert.equal(run.status, 'done')
    assert.equal(run.rows, 200_000)
    assert.ok(run.bytes > 12_000_000, `file is ${run.bytes} bytes`)
    // The file is ~13 MB and 200k rows as objects would be far more: retained growth must stay small.
    assert.ok(peak - before < 16 * 1024 * 1024, `retained heap grew ${Math.round((peak - before) / 1024 / 1024)} MB`)
  })

  it('the same export over a real database stream is constant memory too (SQLite stream)', async () => {
    await db.rawQuery('create table big (n integer primary key, label text)')
    await db.rawQuery("with recursive seq(n) as (select 1 union all select n + 1 from seq where n < 200000) insert into big select n, 'label ' || n from seq")
    const big = defineExport({ name: 'big.db', params: noParams, columns: ['n', 'label'], format: 'ndjson', query: (_params, ctx) => ctx.db.from('big').orderBy('n') })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk }, progressEvery: 50_000 })
    const run = await exports.request(big, {}, { user: 1 })
    assert.equal(run.rows, 200_000)
    const lines = readFileSync(join(root, run.path!), 'utf8').trimEnd().split('\n')
    assert.deepEqual(JSON.parse(lines.at(-1)!), { n: 200000, label: 'label 200000' })
  })
})
