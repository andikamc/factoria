/**
 * Multi-sheet tracked exports and the error code of failed runs, on SQLite with the sync queue. The two-sheet
 * workbook round trip (xlsxWriter) is in packages/spreadsheet/test/reports.test.ts, because reports cannot import it.
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager, Row } from '@factoria-js/database'
import { createQueue } from '@factoria-js/queue'
import { local } from '@factoria-js/storage'
import type { LocalDisk } from '@factoria-js/storage'
import { schema } from '@factoria-js/validator'
import { createExports, defineExport } from '../src/index.ts'
import type { ExportWriter } from '../src/index.ts'
import { resetSchema, seed } from './fixtures.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected
const anyParams = schema.object({}).passthrough()

/** A writer that owns its file (like xlsxWriter) and records what it was given, without writing a real file. */
function recordingSinkWriter(log: string[]): ExportWriter {
  return {
    extension: 'bin',
    contentType: 'application/octet-stream',
    start: () => undefined,
    row: () => '',
    end: () => undefined,
    async open(file: string) {
      log.push(`open ${file}`)
      // writeRows reads the file size after close, so the writer must leave a file behind.
      writeFileSync(file, '')
      return {
        sheet: async (name: string) => {
          log.push(`sheet ${name}`)
        },
        row: async (values: readonly unknown[]) => {
          log.push(`row ${JSON.stringify(values)}`)
        },
        close: async () => {
          log.push('close')
        },
      }
    },
  }
}

describe('@factoria-js/reports multi-sheet exports and error codes [sqlite]', () => {
  let db: DatabaseManager
  let root: string
  let disk: LocalDisk

  beforeEach(async () => {
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    await resetSchema(db)
    await seed(db)
    root = mkdtempSync(join(tmpdir(), 'fct-multi-sheet-'))
    disk = local({ root, signingKey: 'test-key', baseUrl: 'https://files.test' })
  })
  afterEach(async () => {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('defineExport refuses sheets together with columns or query, and refuses neither', () => {
    const sheets = [{ name: 'A', columns: ['id'], query: () => [] as never }]
    assert.throws(() => defineExport({ name: 'both', params: anyParams, columns: ['id'], sheets, format: recordingSinkWriter([]) }), code('FCT_E082'))
    assert.throws(() => defineExport({ name: 'both-query', params: anyParams, query: () => [] as never, sheets, format: recordingSinkWriter([]) }), code('FCT_E082'))
    assert.throws(() => defineExport({ name: 'neither', params: anyParams, format: recordingSinkWriter([]) }), code('FCT_E082'))
    assert.throws(() => defineExport({ name: 'no-sheets', params: anyParams, sheets: [], format: recordingSinkWriter([]) }), code('FCT_E082'))
  })

  it('defineExport refuses sheets with csv and ndjson, which have no sheets', () => {
    const sheets = [{ name: 'A', columns: ['id'], query: () => [] as never }]
    assert.throws(() => defineExport({ name: 'csv-sheets', params: anyParams, sheets }), (error: unknown) => code('FCT_E082')(error) && /format does not support sheets/.test((error as Error).message))
    assert.throws(() => defineExport({ name: 'ndjson-sheets', params: anyParams, sheets, format: 'ndjson' }), code('FCT_E082'))
  })

  it('a multi-sheet export switches sheets in order and totals the rows of every sheet', async () => {
    const log: string[] = []
    const two = defineExport({
      name: 'two-sheets',
      params: anyParams,
      format: recordingSinkWriter(log),
      sheets: [
        { name: 'Paid', columns: ['id'], query: (_params, ctx) => ctx.db.from('orders').where('status', 'paid').orderBy('id') },
        { name: 'Open', columns: ['id'], query: (_params, ctx) => ctx.db.from('orders').where('status', 'open').orderBy('id') },
      ],
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    const run = await exports.request(two, {}, { user: 1 })
    assert.equal(run.status, 'done', run.error ?? '')
    assert.equal(run.rows, 6)
    // Sheets switch in order, and every row lands after its sheet's switch: Paid has 5 rows, Open has 1.
    const paid = log.indexOf('sheet Paid')
    const open = log.indexOf('sheet Open')
    assert.ok(paid >= 0 && open > paid, 'sheets are switched in order')
    assert.equal(log.slice(paid + 1, open).filter((line) => line.startsWith('row ')).length, 5)
    assert.equal(log.slice(open + 1).filter((line) => line.startsWith('row ')).length, 1)
  })

  it('an error code of a timed-out run is stored when the stage migration ran, and absent without it', async () => {
    const stuck = defineExport({
      name: 'stuck-code',
      params: anyParams,
      columns: ['n'],
      query: () => ({
        async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
          await new Promise(() => undefined)
          yield { n: 1 }
        },
      }),
    })
    const withStage = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk }, timeoutMs: 100 })
    const failed = await withStage.request(stuck, {}, { user: 1 })
    assert.equal(failed.status, 'failed')
    assert.match(failed.error ?? '', /exceeded 100 ms/)
    assert.equal((await withStage.find(failed.id, { user: 1 }))?.errorCode, 'FCT_E143')

    await db.rawQuery('alter table export_runs drop column stage')
    await db.rawQuery('alter table export_runs drop column meta')
    const withoutStage = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk }, timeoutMs: 100 })
    const plain = await withoutStage.request(stuck, {}, { user: 2 })
    assert.equal(plain.status, 'failed')
    assert.equal(plain.errorCode, undefined)
    assert.match(plain.error ?? '', /exceeded 100 ms/)
  })
})
