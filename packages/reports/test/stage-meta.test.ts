import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { EventEmitter } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { createQueue } from '@factoria-js/queue'
import { local } from '@factoria-js/storage'
import type { LocalDisk } from '@factoria-js/storage'
import { createExports, defineExport, reportsStageMigration } from '../src/index.ts'
import { resetSchema, seed } from './fixtures.ts'
import { schema } from '@factoria-js/validator'

const tracked = defineExport<Record<string, never>>({
  name: 'tracked.csv',
  params: schema.object({}),
  columns: ['id', 'status'],
  query: async (_params, ctx) => {
    await ctx.stage('reading orders')
    await ctx.meta({ source: 'orders', count: 2, nested: { ok: true } })
    return ctx.db.from('orders').where('status', 'paid').orderBy('id')
  },
})

async function columnNames(db: DatabaseManager): Promise<string[]> {
  return (await db.schema.columns('export_runs')).map((column) => column.name)
}

describe('@factoria-js/reports stage and meta on tracked runs [sqlite]', () => {
  let db: DatabaseManager
  let root: string
  let disk: LocalDisk

  beforeEach(async () => {
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    await resetSchema(db)
    await seed(db)
    root = mkdtempSync(join(tmpdir(), 'fct-stage-'))
    disk = local({ root, signingKey: 'test-key', baseUrl: 'https://files.test' })
  })
  afterEach(async () => {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('persists stage and meta and reads them back on the run', async () => {
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    const run = await exports.request(tracked, {}, { user: 7 })
    assert.equal(run.status, 'done')
    const read = await exports.find(run.id, { user: 7 })
    assert.equal(read?.stage, 'reading orders')
    assert.deepEqual(read?.meta, { source: 'orders', count: 2, nested: { ok: true } })
  })

  it('without the columns the export still succeeds, and the missing migration is named once', async () => {
    await db.rawQuery('alter table export_runs drop column stage')
    await db.rawQuery('alter table export_runs drop column meta')
    const warnings: string[] = []
    const logger = { warn: (_fields: unknown, message: string) => warnings.push(message), error: () => undefined, info: () => undefined, debug: () => undefined }
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk }, events: new EventEmitter(), logger: logger as never })
    const first = await exports.request(tracked, {}, { user: 7 })
    const second = await exports.request(tracked, {}, { user: 8 })
    assert.equal(first.status, 'done')
    assert.equal(second.status, 'done')
    assert.equal(warnings.filter((message) => message.includes('reportsStageMigration')).length, 1)
  })

  it('meta over 64 KiB fails the run with FCT_E082 and never reaches the row', async () => {
    const big = defineExport<Record<string, never>>({
      name: 'big-meta.csv',
      params: schema.object({}),
      columns: ['id'],
      query: async (_params, ctx) => {
        await ctx.meta({ blob: 'x'.repeat(70 * 1024) })
        return ctx.db.from('orders').orderBy('id')
      },
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    const run = await exports.request(big, {}, { user: 7 })
    assert.equal(run.status, 'failed')
    assert.match(run.error ?? '', /larger than 65536 bytes/)
    // The user's payload never reaches the row; the run carries only the error code that fail() recorded.
    const stored = await exports.find(run.id, { user: 7 })
    assert.deepEqual(stored?.meta, { error: { code: 'FCT_E082' } })
    assert.equal(stored?.errorCode, 'FCT_E082')
  })

  it('reportsStageMigration up adds both columns and down removes them', async () => {
    await db.rawQuery('alter table export_runs drop column stage')
    await db.rawQuery('alter table export_runs drop column meta')
    const migration = reportsStageMigration()
    for (const statement of collectStatements(db, () => migration.up({ schema: db.schema } as never))) await db.rawQuery(statement)
    assert.ok((await columnNames(db)).includes('stage'))
    assert.ok((await columnNames(db)).includes('meta'))
    for (const statement of collectStatements(db, () => migration.down({ schema: db.schema } as never))) await db.rawQuery(statement)
    assert.equal((await columnNames(db)).includes('stage'), false)
    assert.equal((await columnNames(db)).includes('meta'), false)
  })
})

/** Statements a migration step plans on the schema builder, without running them. */
function collectStatements(db: DatabaseManager, step: () => void): string[] {
  const before = db.schema.toSQL().length
  step()
  return db.schema.toSQL().slice(before)
}
