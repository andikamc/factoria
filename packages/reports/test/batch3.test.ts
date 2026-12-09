/**
 * Batch 3 of @factoria-js/reports: csvWriter options & serialization, splitWriter multi-part exports,
 * persistent idempotency + reportsIdempotencyMigration, reuseDoneMs, exports.wait / waitMs,
 * tieredDatatable, and per-column DataTables search. Tested on SQLite.
 */
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager, Row } from '@factoria-js/database'
import { createQueue, createQueueTables, databaseQueueDriver } from '@factoria-js/queue'
import { local } from '@factoria-js/storage'
import type { LocalDisk } from '@factoria-js/storage'
import { schema } from '@factoria-js/validator'
import {
  createExports,
  csvField,
  csvWriter,
  datatable,
  defineExport,
  ndjsonWriter,
  reportsIdempotencyMigration,
  splitWriter,
  tieredDatatable,
} from '../src/index.ts'
import type { ExportPart, ExportWriter } from '../src/index.ts'
import { resetSchema, seed } from './fixtures.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected
const noParams = schema.object({})

function sha256(buf: Uint8Array | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function collectStatements(db: DatabaseManager, step: () => void): string[] {
  const before = db.schema.toSQL().length
  step()
  return db.schema.toSQL().slice(before)
}

describe('@factoria-js/reports batch 3 [sqlite]', () => {
  let db: DatabaseManager
  let root: string
  let disk: LocalDisk

  beforeEach(async () => {
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    await resetSchema(db)
    await seed(db)
    root = mkdtempSync(join(tmpdir(), 'fct-batch3-'))
    disk = local({ root, signingKey: 'test-key', baseUrl: 'https://files.test' })
  })

  afterEach(async () => {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  // ── 1. csvWriter options & serialize/text ──────────────────────────────────

  it('csvWriter supports custom delimiter, lineEnding, nullValue, and sanitizeNewlines', () => {
    const cols = [{ key: 'a', label: 'A,1' }, { key: 'b', label: 'B;2' }]
    const writer = csvWriter({
      delimiter: ';',
      lineEnding: '\n',
      nullValue: 'NULL',
      sanitizeNewlines: true,
    })

    // Comma in header is NOT quoted when delimiter is ';', whereas ';' IS quoted.
    assert.equal(writer.start(cols), 'A,1;"B;2"\n')

    const row = writer.row([null, 'hello\r\nworld\nfoo\rbar;baz'], cols)
    assert.equal(row, 'NULL;"hello world foo bar;baz"\n')

    // Formula guard still triggers after newline sanitization.
    assert.equal(writer.row([undefined, '\r\n=1+1'], cols), "NULL;' =1+1\n")
    assert.equal(writer.row(['x,y', 'a;b'], cols), 'x,y;"a;b"\n')

    // Defaults remain unchanged.
    const dflt = csvWriter()
    assert.equal(dflt.start([{ key: 'a' }, { key: 'b' }]), 'a,b\r\n')
    assert.equal(dflt.row([null, 'a,b'], [{ key: 'a' }, { key: 'b' }]), ',"a,b"\r\n')
  })

  it('csvWriter validates delimiter and lineEnding with FCT_E082', () => {
    for (const bad of ['', '::', '"', '\r', '\n']) {
      assert.throws(() => csvWriter({ delimiter: bad }), code('FCT_E082'))
    }
    assert.throws(() => csvWriter({ lineEnding: '\r' as '\n' }), code('FCT_E082'))
  })

  it('csvField / csvWriter / ndjsonWriter handle Date, Temporal types, and non-finite numbers consistently', () => {
    const d = new Date('2026-03-01T12:34:56.789Z')
    const badDate = new Date('invalid')
    const pd = Temporal.PlainDate.from('2026-03-01')
    const inst = Temporal.Instant.from('2026-03-01T12:34:56Z')
    const pdt = Temporal.PlainDateTime.from('2026-03-01T12:34:56')
    const zdt = Temporal.ZonedDateTime.from('2026-03-01T12:34:56+07:00[Asia/Jakarta]')

    assert.equal(csvField(d), '2026-03-01T12:34:56.789Z')
    assert.equal(csvField(badDate), '')
    assert.equal(csvField(pd), '2026-03-01')
    assert.equal(csvField(inst), '2026-03-01T12:34:56Z')
    assert.equal(csvField(pdt), '2026-03-01T12:34:56')
    assert.equal(csvField(zdt), '2026-03-01T12:34:56+07:00[Asia/Jakarta]')
    assert.equal(csvField(Number.NaN, 'prefix', { nullValue: 'NULL' }), '')
    assert.equal(csvField(Number.POSITIVE_INFINITY, 'prefix', { nullValue: 'NULL' }), '')
    assert.equal(csvField(Number.NEGATIVE_INFINITY), '')
    assert.equal(csvField(null, 'prefix', { nullValue: 'NULL' }), 'NULL')
    assert.equal(csvField(-3), '-3')

    const ndjson = ndjsonWriter()
    const cols = [{ key: 'd' }, { key: 'bad' }, { key: 'pd' }, { key: 'inst' }, { key: 'pdt' }, { key: 'zdt' }, { key: 'nan' }, { key: 'inf' }]
    const parsed = JSON.parse(String(ndjson.row([d, badDate, pd, inst, pdt, zdt, Number.NaN, Number.POSITIVE_INFINITY], cols)))
    assert.deepEqual(parsed, {
      d: '2026-03-01T12:34:56.789Z',
      bad: null,
      pd: '2026-03-01',
      inst: '2026-03-01T12:34:56Z',
      pdt: '2026-03-01T12:34:56',
      zdt: '2026-03-01T12:34:56+07:00[Asia/Jakarta]',
      nan: null,
      inf: null,
    })
  })

  // ── 2. Split output ────────────────────────────────────────────────────────

  it('splitWriter validation rejects sink writers and non-positive limits', () => {
    const sinkWriter: ExportWriter = {
      extension: 'bin',
      contentType: 'application/octet-stream',
      start: () => undefined,
      row: () => '',
      end: () => undefined,
      open: async () => ({ row: async () => undefined, close: async () => undefined }),
    }
    assert.throws(() => splitWriter(sinkWriter, { maxRows: 10 }), code('FCT_E082'))
    assert.throws(() => splitWriter(csvWriter(), { maxBytes: 0 }), code('FCT_E082'))
    assert.throws(() => splitWriter(csvWriter(), { maxRows: 1.5 }), code('FCT_E082'))
    assert.throws(() => splitWriter(csvWriter(), { maxRows: -1 }), code('FCT_E082'))
  })

  it('splitWriter splits by maxRows via createExports, records parts in meta, supports part downloads and pruning', async () => {
    const def = defineExport({
      name: 'orders.split',
      params: noParams,
      columns: ['id', 'status'],
      format: splitWriter(csvWriter(), { maxRows: 2 }),
      query: (_p, ctx) => ctx.db.from('orders').where('status', 'paid').orderBy('id'),
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    const run = await exports.request(def, {}, { user: 1 })
    assert.equal(run.status, 'done')
    assert.equal(run.rows, 5)

    const stored = await exports.find(run.id, { user: 1 })
    const parts = stored?.meta?.parts as readonly ExportPart[]
    assert.equal(parts.length, 3)
    assert.deepEqual(parts.map((p) => p.rows), [2, 2, 1])
    assert.match(parts[0]!.path, new RegExp(`^exports/orders\\.split/${run.id}-0001\\.csv$`))
    assert.match(parts[1]!.path, new RegExp(`^exports/orders\\.split/${run.id}-0002\\.csv$`))
    assert.match(parts[2]!.path, new RegExp(`^exports/orders\\.split/${run.id}-0003\\.csv$`))
    assert.equal(stored?.path, parts[0]!.path)
    assert.equal(stored?.bytes, parts.reduce((sum, p) => sum + p.bytes, 0))

    for (const part of parts) {
      const bytes = readFileSync(join(root, part.path))
      assert.equal(bytes.byteLength, part.bytes)
      assert.equal(sha256(bytes), part.sha256)
    }
    assert.equal(readFileSync(join(root, parts[0]!.path), 'utf8'), 'id,status\r\n1,paid\r\n2,paid\r\n')
    assert.equal(readFileSync(join(root, parts[1]!.path), 'utf8'), 'id,status\r\n4,paid\r\n5,paid\r\n')
    assert.equal(readFileSync(join(root, parts[2]!.path), 'utf8'), 'id,status\r\n6,paid\r\n')

    const url2 = new URL(await exports.downloadUrl(run.id, { user: 1, part: 2 }))
    assert.ok(disk.verifyTemporaryUrl(parts[1]!.path, Number(url2.searchParams.get('expires')), url2.searchParams.get('signature')!))
    await assert.rejects(() => exports.downloadUrl(run.id, { user: 1, part: 4 }), code('FCT_E073'))

    // Pruning deletes every part file.
    const pruned = await exports.pruneExpired(Temporal.Now.instant().add({ hours: 48 }))
    assert.equal(pruned, 1)
    for (const part of parts) assert.equal(existsSync(join(root, part.path)), false)
  })

  it('splitWriter supports repeatHeader: false and maxBytes rotation', async () => {
    const def = defineExport({
      name: 'orders.bytes',
      params: noParams,
      columns: ['id', 'label'],
      format: splitWriter(csvWriter({ lineEnding: '\n' }), { maxBytes: 24, repeatHeader: false }),
      query: () => [
        { id: 1, label: 'aaaaaa' },
        { id: 2, label: 'bbbbbb' },
        { id: 3, label: 'cccccc' },
      ] as unknown as AsyncIterable<Row>,
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    const run = await exports.request(def, {}, { user: 2 })
    assert.equal(run.status, 'done')
    const parts = (await exports.find(run.id, { user: 2 }))!.meta!.parts as readonly ExportPart[]
    assert.ok(parts.length >= 2)
    assert.equal(readFileSync(join(root, parts[0]!.path), 'utf8'), 'id,label\n1,aaaaaa\n')
    assert.equal(readFileSync(join(root, parts[1]!.path), 'utf8'), '2,bbbbbb\n3,cccccc\n')
  })

  it('splitWriter cleans up already-uploaded parts if a later part upload fails', async () => {
    let calls = 0
    const flakyDisk: LocalDisk = {
      ...disk,
      putFile: async (path, file, putOptions) => {
        if (++calls === 2) throw new Error('disk full (simulated)')
        await disk.putFile(path, file, putOptions)
      },
    }
    const def = defineExport({
      name: 'orders.fail-split',
      params: noParams,
      columns: ['id'],
      format: splitWriter(csvWriter(), { maxRows: 2 }),
      query: (_p, ctx) => ctx.db.from('orders').orderBy('id'),
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: flakyDisk } })
    const run = await exports.request(def, {}, { user: 1 })
    assert.equal(run.status, 'failed')
    assert.equal(existsSync(join(root, `exports/orders.fail-split/${run.id}-0001.csv`)), false)
  })

  // ── 3. Persistent idempotency ──────────────────────────────────────────────

  it('idempotencyKey returns the existing run (even after completion/failure) per (owner, key)', async () => {
    let queryCalls = 0
    const def = defineExport({
      name: 'idem.csv',
      params: noParams,
      columns: ['id'],
      query: (_p, ctx) => {
        queryCalls++
        return ctx.db.from('orders').orderBy('id')
      },
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })

    const first = await exports.request(def, {}, { user: 'u1', idempotencyKey: 'req-1' })
    assert.equal(first.status, 'done')
    assert.equal(first.idempotencyKey, 'req-1')
    assert.equal(queryCalls, 1)

    // Retrying with the same key after completion returns the same run without re-running.
    const retried = await exports.request(def, {}, { user: 'u1', idempotencyKey: 'req-1' })
    assert.equal(retried.id, first.id)
    assert.equal(retried.status, 'done')
    assert.equal(queryCalls, 1)

    // Same key for a different user starts a separate run.
    const otherUser = await exports.request(def, {}, { user: 'u2', idempotencyKey: 'req-1' })
    assert.notEqual(otherUser.id, first.id)
    assert.equal(queryCalls, 2)

    // Failed run is also returned on retry.
    const failing = defineExport({
      name: 'idem.fail',
      params: noParams,
      columns: ['id'],
      query: () => {
        throw new Error('boom')
      },
    })
    const failed1 = await exports.request(failing, {}, { user: 'u1', idempotencyKey: 'req-fail' })
    assert.equal(failed1.status, 'failed')
    const failed2 = await exports.request(failing, {}, { user: 'u1', idempotencyKey: 'req-fail' })
    assert.equal(failed2.id, failed1.id)
    assert.equal(failed2.status, 'failed')
  })

  it('without idempotency_key column: requests without key work, requests with key fail with FCT_E082 naming reportsIdempotencyMigration', async () => {
    await db.rawQuery('drop index if exists export_runs_user_idempotency_unique')
    await db.rawQuery('alter table export_runs drop column idempotency_key')

    const def = defineExport({
      name: 'no-idem.csv',
      params: noParams,
      columns: ['id'],
      query: (_p, ctx) => ctx.db.from('orders').orderBy('id'),
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })

    // Without idempotencyKey: unchanged behaviour.
    const ok = await exports.request(def, {}, { user: 1 })
    assert.equal(ok.status, 'done')
    assert.equal(ok.idempotencyKey, undefined)

    // With idempotencyKey: clear FCT_E082 naming reportsIdempotencyMigration.
    await assert.rejects(
      () => exports.request(def, {}, { user: 1, idempotencyKey: 'abc' }),
      (error: unknown) => code('FCT_E082')(error) && /reportsIdempotencyMigration/.test((error as Error).message),
    )

    // Running reportsIdempotencyMigration up/down works cleanly.
    const migration = reportsIdempotencyMigration()
    for (const statement of collectStatements(db, () => migration.up({ schema: db.schema } as never))) await db.rawQuery(statement)
    const namesAfterUp = (await db.schema.columns('export_runs')).map((c) => c.name)
    assert.ok(namesAfterUp.includes('idempotency_key'))

    const withKey = await exports.request(def, {}, { user: 1, idempotencyKey: 'after-migrate' })
    assert.equal(withKey.status, 'done')
    assert.equal(withKey.idempotencyKey, 'after-migrate')

    for (const statement of collectStatements(db, () => migration.down({ schema: db.schema } as never))) await db.rawQuery(statement)
    const namesAfterDown = (await db.schema.columns('export_runs')).map((c) => c.name)
    assert.equal(namesAfterDown.includes('idempotency_key'), false)
  })

  // ── 4. reuseDoneMs ─────────────────────────────────────────────────────────

  it('reuseDoneMs reuses a matching recent done run and ignores older, failed, or different-params runs', async () => {
    let executions = 0
    const def = defineExport({
      name: 'reuse.csv',
      params: schema.object({ status: schema.string() }),
      columns: ['id'],
      query: ({ status }, ctx) => {
        executions++
        return ctx.db.from('orders').where('status', status).orderBy('id')
      },
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })

    const run1 = await exports.request(def, { status: 'paid' }, { user: 1 })
    assert.equal(executions, 1)

    // Same export + user + params within 60 s -> reused.
    const reused = await exports.request(def, { status: 'paid' }, { user: 1, reuseDoneMs: 60_000 })
    assert.equal(reused.id, run1.id)
    assert.equal(executions, 1)

    // Different params -> new run.
    const diffParams = await exports.request(def, { status: 'open' }, { user: 1, reuseDoneMs: 60_000 })
    assert.notEqual(diffParams.id, run1.id)
    assert.equal(executions, 2)

    // Different user -> new run.
    const diffUser = await exports.request(def, { status: 'paid' }, { user: 2, reuseDoneMs: 60_000 })
    assert.notEqual(diffUser.id, run1.id)
    assert.equal(executions, 3)

    // Age run1 past reuseDoneMs -> new run.
    await db.from('export_runs').where('id', run1.id).update({ finished_at: Temporal.Now.instant().subtract({ minutes: 5 }) })
    const expiredWindow = await exports.request(def, { status: 'paid' }, { user: 1, reuseDoneMs: 60_000 })
    assert.notEqual(expiredWindow.id, run1.id)
    assert.equal(executions, 4)
  })

  // ── 5. exports.wait and waitMs ─────────────────────────────────────────────

  it('exports.wait resolves on completion, rejects with FCT_E143 on timeout, and respects AbortSignal', async () => {
    await createQueueTables(db)
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => db }) })
    const exports = createExports({ database: () => db, queue, disks: { local: disk } })
    const def = defineExport({
      name: 'wait.csv',
      params: noParams,
      columns: ['id'],
      query: (_p, ctx) => ctx.db.from('orders').orderBy('id'),
    })

    const queued = await exports.request(def, {}, { user: 'ana' })
    assert.equal(queued.status, 'queued')

    // Missing / another user's run is FCT_E073.
    await assert.rejects(() => exports.wait(queued.id, { user: 'other' }), code('FCT_E073'))

    // Timeout throws FCT_E143.
    await assert.rejects(() => exports.wait(queued.id, { user: 'ana' }, { timeoutMs: 40, pollMs: 15 }), code('FCT_E143'))

    // AbortSignal aborts early.
    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error('cancelled by caller')), 25)
    await assert.rejects(() => exports.wait(queued.id, { user: 'ana' }, { timeoutMs: 5000, pollMs: 20, signal: ac.signal }), /cancelled by caller/)

    // Completing in background resolves wait().
    const waiting = exports.wait(queued.id, { user: 'ana' }, { timeoutMs: 2000, pollMs: 20 })
    const worker = new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        queue.work({ queue: 'exports', maxJobs: 1, pollMs: 5 }).then(() => resolve(), reject)
      }, 30)
    })
    const [finished] = await Promise.all([waiting, worker])
    assert.equal(finished.status, 'done')
    assert.equal(finished.id, queued.id)
  })

  it('request({ waitMs }) returns finished run if completed within waitMs, else returns queued/running run', async () => {
    await createQueueTables(db)
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => db }) })
    const exports = createExports({ database: () => db, queue, disks: { local: disk } })
    const def = defineExport({
      name: 'wait-req.csv',
      params: noParams,
      columns: ['id'],
      query: (_p, ctx) => ctx.db.from('orders').orderBy('id'),
    })

    // No worker running: waitMs expires and returns the queued run (202 case).
    const stillQueued = await exports.request(def, {}, { user: 'u1', waitMs: 30 })
    assert.equal(stillQueued.status, 'queued')

    // Worker runs shortly after request(): waitMs returns the done run.
    const worker = new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        queue.work({ queue: 'exports', maxJobs: 2, pollMs: 5 }).then(() => resolve(), reject)
      }, 25)
    })
    const [doneRun] = await Promise.all([exports.request(def, {}, { user: 'u2', waitMs: 2000 }), worker])
    assert.equal(doneRun.status, 'done')
    assert.equal(doneRun.rows, 6)
  })

  // ── 6. tieredDatatable ─────────────────────────────────────────────────────

  it('tieredDatatable answers from cold first, respects coldHas=true when cold is empty, and falls back to hot when coldHas=false', async () => {
    await db.rawQuery('create table archive_orders (id integer primary key, status text, tenant_id integer)')
    await db.from('archive_orders').insert([
      { id: 101, status: 'archived', tenant_id: 1 },
      { id: 102, status: 'archived', tenant_id: 1 },
    ])

    const options = { columns: { id: { orderable: true }, status: { searchable: true, orderable: true } } }
    const cold = { query: db.from('archive_orders'), scope: (q: ReturnType<typeof db.from>) => q.where('tenant_id', 1), dialect: db.dialect }
    const hot = { query: db.from('orders'), scope: (q: ReturnType<typeof db.from>) => q.where('tenant_id', 1), dialect: db.dialect }

    // Cold has matching rows -> returns tier 'cold' without calling hot.
    const fromCold = await tieredDatatable({ cold, hot, coldHas: () => false }, options, { search: 'archived' })
    assert.equal(fromCold.tier, 'cold')
    assert.deepEqual(fromCold.data.map((r) => (r as { id: number }).id), [101, 102])

    // Cold returns 0 rows, coldHas says the range IS in cold -> stays 'cold' with 0 rows.
    const emptyInCold = await tieredDatatable({ cold, hot, coldHas: () => true }, options, { search: 'paid' })
    assert.equal(emptyInCold.tier, 'cold')
    assert.equal(emptyInCold.data.length, 0)

    // Cold returns 0 rows, coldHas says range is NOT in cold -> falls back to 'hot'.
    const fromHot = await tieredDatatable({ cold, hot, coldHas: async () => false }, options, { search: 'paid' })
    assert.equal(fromHot.tier, 'hot')
    assert.deepEqual(fromHot.data.map((r) => (r as { id: number }).id), [1, 2, 4, 6])
  })

  // ── 7. Per-column DataTables search ────────────────────────────────────────

  it('datatable applies per-column search case-insensitively with bound escaped values and enforces searchable columns', async () => {
    const source = { query: db.from('customers'), scope: (q: ReturnType<typeof db.from>) => q.whereNull('deleted_at'), dialect: db.dialect }
    const options = {
      columns: {
        id: { orderable: true },
        name: { searchable: true, orderable: true },
        city: { searchable: true, orderable: true },
      },
    }

    // Per-column search by position (city = 'jakarta') and by declared data name (name = '100%').
    const byCity = await datatable(source, options, {
      columns: [{ data: null, search: { value: '' } }, { data: null }, { data: null, search: { value: 'JAKARTA' } }],
    })
    assert.deepEqual(byCity.data.map((r) => (r as { name: string }).name), ['Ann'])

    // Escapes LIKE wildcards % and _ and binds SQL injection attempts safely.
    const literalPercent = await datatable(source, options, {
      columns: [{ data: 'name', search: { value: '100%' } }],
    })
    assert.deepEqual(literalPercent.data.map((r) => (r as { name: string }).name), ['Cid 100%'])

    const injected = await datatable(source, options, {
      columns: [{ data: 'name', search: { value: "ann' or 1=1 --" } }],
    })
    assert.equal(injected.recordsFiltered, 0)

    // Combines global search AND per-column search.
    const combined = await datatable(source, options, {
      search: { value: 'b' },
      columns: [{ data: 'city', search: { value: 'bandung' } }],
    })
    assert.deepEqual(combined.data.map((r) => (r as { name: string }).name), ['Bob'])

    // Refuses non-searchable or undeclared column with FCT_E128 when search value is non-empty.
    await assert.rejects(() => datatable(source, options, { columns: [{ data: 'id', search: { value: '1' } }] }), code('FCT_E128'))
    await assert.rejects(() => datatable(source, options, { columns: [{ data: 'secret', search: { value: 'x' } }] }), code('FCT_E128'))
    await assert.rejects(() => datatable(source, options, { columns: [{ data: 'name', search: { value: 'a'.repeat(201) } }] }), code('FCT_E042'))

    // Non-searchable column with empty search string (standard DataTables payload) is allowed.
    const emptyOnNonSearchable = await datatable(source, options, {
      columns: [{ data: 'id', search: { value: '   ' } }, { data: 'name', search: { value: 'bob' } }],
    })
    assert.equal(emptyOnNonSearchable.recordsFiltered, 1)
  })
})
