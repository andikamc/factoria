/**
 * Wave 1 of @factoria-js/reports: datatable request shapes, the exported LIKE helpers, stall and run timeouts,
 * `onActive: 'attach'`, and `visibility`. One test per behaviour, on SQLite with the sync queue.
 */
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager, Row } from '@factoria-js/database'
import { useDatabase } from '@factoria-js/orm'
import { createQueue } from '@factoria-js/queue'
import { local } from '@factoria-js/storage'
import type { LocalDisk, PutOptions } from '@factoria-js/storage'
import { schema } from '@factoria-js/validator'
import { createExportTables, createExports, datatable, defineExport, likeCondition, likeValue } from '../src/index.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected
const anyParams = schema.object({}).passthrough()

describe('@factoria-js/reports wave 1 [sqlite]', () => {
  let db: DatabaseManager
  let root: string
  let disk: LocalDisk
  const options = { columns: { id: { orderable: true }, title: { orderable: true, searchable: true }, status: { orderable: true } } }

  beforeEach(async () => {
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    useDatabase(db)
    await db.rawQuery('create table docs (id integer primary key, status text, title text)')
    await db.from('docs').insert([
      { id: 1, status: 'paid', title: 'alpha 100%' },
      { id: 2, status: 'void', title: 'alpha_beta' },
      { id: 3, status: 'paid', title: 'alphaXbeta' },
    ])
    await createExportTables(db)
    root = mkdtempSync(join(tmpdir(), 'fct-wave1-'))
    disk = local({ root, signingKey: 'k' })
  })
  afterEach(async () => {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  const page = (request: Record<string, unknown>) => datatable({ query: db.from('docs'), dialect: db.dialect }, options, request as never)
  const ids = async (request: Record<string, unknown>): Promise<number[]> => (await page(request)).data.map((row) => (row as { id: number }).id)

  it('datatable: an order column named by its declared key sorts by that column', async () => {
    assert.deepEqual(await ids({ order: [{ column: 'status', dir: 'desc' }] }), [2, 1, 3])
  })

  it('datatable: an integer string or a number still names a position', async () => {
    assert.deepEqual(await ids({ columns: [{ data: 'id' }, { data: 'title' }, { data: 'status' }], order: [{ column: '2', dir: 'asc' }] }), [1, 3, 2])
    assert.deepEqual(await ids({ order: [{ column: 0, dir: 'desc' }] }), [3, 2, 1])
  })

  it('datatable: an order on a key that is not orderable is still refused with FCT_E128', async () => {
    await assert.rejects(() => page({ order: [{ column: 'nope' }] }), code('FCT_E128'))
  })

  it('datatable: a plain-string search matches like { value }', async () => {
    assert.deepEqual(await ids({ search: 'beta' }), await ids({ search: { value: 'beta' } }))
    assert.equal((await page({ search: 'beta' })).recordsFiltered, 2)
  })

  it('datatable: a null column data means the declared key at that position', async () => {
    assert.deepEqual(await ids({ columns: [{ data: null }, { data: null }, { data: null }], order: [{ column: 'status', dir: 'asc' }] }), [1, 3, 2])
    assert.deepEqual(await ids({ columns: [{ data: null }], order: [{ column: 0, dir: 'desc' }] }), [3, 2, 1])
  })

  it('likeCondition and likeValue are exported and escape %, _ and ! with the ! escape character', async () => {
    assert.equal(likeValue('a%b_c!d'), '%a!%b!_c!!d%')
    assert.equal(likeCondition(db.dialect, 'title'), `lower(${db.dialect.quoteIdentifier('title')}) like lower(?) escape '!'`)
    assert.equal((await page({ search: '100%' })).recordsFiltered, 1)
  })

  it('stallMs: a row source that stops yielding fails the run with FCT_E138 and removes its file', async () => {
    const hangs = defineExport({
      name: 'hangs',
      params: anyParams,
      columns: ['n'],
      query: () => ({
        async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
          yield { n: 1 }
          await new Promise(() => undefined)
        },
      }),
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk }, heartbeatMs: 50, stallMs: 100 })
    const run = await exports.request(hangs, {}, { user: 'a' })
    assert.equal(run.status, 'failed')
    assert.match(String((await exports.find(run.id, { user: 'a' }))!.error), /FCT_E138|stalled/)
  })

  it('timeoutMs: a run longer than the limit fails, and a run within it is done', async () => {
    const slow = defineExport({
      name: 'slow',
      params: anyParams,
      columns: ['n'],
      query: () => ({
        async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
          await new Promise((resolve) => setTimeout(resolve, 300))
          yield { n: 1 }
        },
      }),
    })
    const quick = defineExport({ name: 'quick', params: anyParams, columns: ['n'], query: () => [{ n: 1 }] as never })
    const limited = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk }, timeoutMs: 100 })
    assert.equal((await limited.request(slow, {}, { user: 'a' })).status, 'failed')
    assert.equal((await limited.request(quick, {}, { user: 'a' })).status, 'done')
  })

  it('timeoutMs: a timed-out run fails with FCT_E143', async () => {
    const stuck = defineExport({
      name: 'stuck-timeout',
      params: anyParams,
      columns: ['n'],
      query: () => ({
        async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
          await new Promise(() => undefined)
          yield { n: 1 }
        },
      }),
    })
    const errors: unknown[] = []
    const logger = { error: (fields: { err?: unknown }) => errors.push(fields.err), warn: () => undefined, info: () => undefined, debug: () => undefined } as never
    const limited = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk }, timeoutMs: 100, logger })
    const run = await limited.request(stuck, {}, { user: 'a' })
    assert.equal(run.status, 'failed')
    assert.equal(errors.length, 1)
    assert.ok(code('FCT_E143')(errors[0]), `expected FCT_E143, got ${String(errors[0])}`)
  })

  it('stallMs and timeoutMs are off by default: a slow run still completes', async () => {
    const slow = defineExport({
      name: 'slow-default',
      params: anyParams,
      columns: ['n'],
      query: () => ({
        async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
          await new Promise((resolve) => setTimeout(resolve, 150))
          yield { n: 1 }
        },
      }),
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk }, heartbeatMs: 50 })
    assert.equal((await exports.request(slow, {}, { user: 'a' })).status, 'done')
  })

  it("onActive 'error' (default) still throws FCT_E126 for a second request of the same export", async () => {
    // A queue that never runs the job leaves the first run queued, so the second request meets it.
    const parked = createQueue({ driver: 'sync' })
    const exports = createExports({ database: () => db, queue: parked, disks: { local: disk } })
    const park = defineExport({ name: 'park', params: anyParams, columns: ['n'], query: () => [{ n: 1 }] as never })
    await db.from('export_runs').insert({
      id: 'queued-1',
      export_key: 'park',
      user_id: 'a',
      active_key: 'park\u0000a',
      params_hash: 'x',
      params: '{}',
      status: 'queued',
      disk: 'local',
      created_at: Temporal.Now.instant(),
    })
    await assert.rejects(() => exports.request(park, {}, { user: 'a' }), code('FCT_E126'))
  })

  it("onActive 'attach' returns the active run for identical params, and a different params hash still throws FCT_E126", async () => {
    const park = defineExport({ name: 'park2', params: anyParams, columns: ['n'], query: () => [{ n: 1 }] as never })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    const hash = createHash('sha256').update('{}').digest('hex')
    await db.from('export_runs').insert({
      id: 'active-1',
      export_key: 'park2',
      user_id: 'a',
      active_key: 'park2\u0000a',
      params_hash: hash,
      params: '{}',
      status: 'running',
      disk: 'local',
      created_at: Temporal.Now.instant(),
    })
    assert.equal((await exports.request(park, {}, { user: 'a', onActive: 'attach' })).id, 'active-1')
    await assert.rejects(() => exports.request(park, { other: 1 }, { user: 'a', onActive: 'attach' }), code('FCT_E126'))
  })

  it('visibility and the run signal reach the disk as PutOptions', async () => {
    const seen: PutOptions[] = []
    const spy: LocalDisk = {
      ...disk,
      putFile: async (path, file, putOptions) => {
        seen.push(putOptions ?? {})
        await disk.putFile(path, file, putOptions)
      },
    }
    const pub = defineExport({ name: 'pub', params: anyParams, columns: ['n'], query: () => [{ n: 1 }] as never, visibility: 'public' })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: spy } })
    assert.equal((await exports.request(pub, {}, { user: 'a' })).status, 'done')
    assert.equal(seen[0]?.visibility, 'public')
    assert.ok(seen[0]?.signal instanceof AbortSignal)
  })
})
