import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { csvWriter, writeSplitFiles } from '../src/index.ts'
import type { ExportColumn, ExportWriter } from '../src/index.ts'

const columns: readonly ExportColumn[] = [{ key: 'id', label: 'ID' }, { key: 'name', label: 'Name' }]

function rowsOf(count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => ({ id: index + 1, name: `row ${index + 1}` }))
}

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

async function* asyncRows(): AsyncGenerator<Record<string, unknown>> {
  yield { id: 1, name: 'a' }
  yield { id: 2, name: 'b' }
}

describe('writeSplitFiles', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fct-split-files-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('rotates by maxRows and repeats the header in each part', async () => {
    const result = await writeSplitFiles(dir, columns, rowsOf(5), { writer: csvWriter(), filenamePrefix: 'orders', maxRows: 2 })
    assert.deepEqual(result.parts.map((part) => [part.filename, part.rows]), [
      ['orders_part001.csv', 2],
      ['orders_part002.csv', 2],
      ['orders_part003.csv', 1],
    ])
    assert.equal(result.totalRows, 5)
    assert.equal(readFileSync(join(dir, 'orders_part002.csv'), 'utf8'), 'ID,Name\r\n3,row 3\r\n4,row 4\r\n')
  })

  it('omits the header on later parts when repeatHeader is false', async () => {
    await writeSplitFiles(dir, columns, rowsOf(3), { writer: csvWriter(), filenamePrefix: 'orders', maxRows: 2, repeatHeader: false })
    assert.equal(readFileSync(join(dir, 'orders_part002.csv'), 'utf8'), '3,row 3\r\n')
  })

  it('rotates by maxBytes before a row that would exceed it', async () => {
    const writer = csvWriter()
    const header = 'ID,Name\r\n'
    const row = '1,row 1\r\n'
    const result = await writeSplitFiles(dir, columns, rowsOf(4), { writer, filenamePrefix: 'bytes', maxBytes: header.length + row.length * 2 })
    assert.equal(result.parts.length, 2)
    for (const part of result.parts) assert.ok(part.bytes <= header.length + row.length * 2)
    assert.equal(result.totalRows, 4)
  })

  it('names one part with no suffix under single-when-one, and numbers under numbered', async () => {
    const single = await writeSplitFiles(dir, columns, rowsOf(2), { writer: csvWriter(), filenamePrefix: 'one' })
    assert.deepEqual(single.parts.map((part) => part.filename), ['one.csv'])
    assert.ok(statSync(join(dir, 'one.csv')).isFile())

    const numbered = await writeSplitFiles(dir, columns, rowsOf(2), { writer: csvWriter(), filenamePrefix: 'two', naming: 'numbered' })
    assert.deepEqual(numbered.parts.map((part) => part.filename), ['two_part001.csv'])
    assert.ok(statSync(join(dir, 'two_part001.csv')).isFile())
  })

  it('reports sha256 and bytes that match the file contents', async () => {
    const result = await writeSplitFiles(dir, columns, rowsOf(5), { writer: csvWriter(), filenamePrefix: 'hash', maxRows: 2 })
    for (const part of result.parts) {
      assert.equal(part.sha256, sha256(part.path))
      assert.equal(part.bytes, statSync(part.path).size)
      assert.equal(part.path, join(dir, part.filename))
    }
    assert.equal(result.totalBytes, result.parts.reduce((sum, part) => sum + part.bytes, 0))
  })

  it('writes files with mode 0o600', async () => {
    const result = await writeSplitFiles(dir, columns, rowsOf(1), { writer: csvWriter(), filenamePrefix: 'mode' })
    assert.equal(statSync(result.parts[0]!.path).mode & 0o777, 0o600)
  })

  it('accepts object rows by column key and array rows by position', async () => {
    const fromObjects = await writeSplitFiles(dir, columns, rowsOf(1), { writer: csvWriter(), filenamePrefix: 'objects' })
    const fromArrays = await writeSplitFiles(dir, columns, [[7, 'seven']], { writer: csvWriter(), filenamePrefix: 'arrays' })
    assert.equal(readFileSync(fromObjects.parts[0]!.path, 'utf8'), 'ID,Name\r\n1,row 1\r\n')
    assert.equal(readFileSync(fromArrays.parts[0]!.path, 'utf8'), 'ID,Name\r\n7,seven\r\n')
  })

  it('accepts an async row source', async () => {
    const result = await writeSplitFiles(dir, columns, asyncRows(), { writer: csvWriter(), filenamePrefix: 'async' })
    assert.equal(result.totalRows, 2)
  })

  it('writes no file and returns no parts for zero rows', async () => {
    const result = await writeSplitFiles(dir, columns, [], { writer: csvWriter(), filenamePrefix: 'empty' })
    assert.deepEqual(result, { totalRows: 0, totalBytes: 0, parts: [] })
    assert.deepEqual(readdirSync(dir), [])
  })

  it('removes written parts and rejects when aborted mid-way', async () => {
    const controller = new AbortController()
    const reason = new Error('stop')
    async function* source(): AsyncGenerator<Record<string, unknown>> {
      yield { id: 1, name: 'a' }
      yield { id: 2, name: 'b' }
      controller.abort(reason)
      yield { id: 3, name: 'c' }
    }
    await assert.rejects(writeSplitFiles(dir, columns, source(), { writer: csvWriter(), filenamePrefix: 'abort', maxRows: 1, signal: controller.signal }), (error: unknown) => error === reason)
    assert.deepEqual(readdirSync(dir), [])
  })

  it('removes written parts when the writer throws', async () => {
    const failing: ExportWriter = {
      extension: 'csv',
      contentType: 'text/csv',
      start: () => 'ID,Name\n',
      row: (values) => {
        if (values[0] === 3) throw new Error('writer broke')
        return `${String(values[0])},${String(values[1])}\n`
      },
      end: () => undefined,
    }
    await assert.rejects(writeSplitFiles(dir, columns, rowsOf(4), { writer: failing, filenamePrefix: 'fail', maxRows: 2 }), /writer broke/)
    assert.deepEqual(readdirSync(dir), [])
  })

  it('refuses a sink-based writer, an invalid prefix, maxRows, or maxBytes', async () => {
    const sink: ExportWriter = { ...csvWriter(), open: async () => ({ row: async () => undefined, close: async () => undefined }) }
    await assert.rejects(writeSplitFiles(dir, columns, rowsOf(1), { writer: sink, filenamePrefix: 'sink' }), { code: 'FCT_E082' })
    await assert.rejects(writeSplitFiles(dir, columns, rowsOf(1), { writer: csvWriter(), filenamePrefix: '../escape' }), { code: 'FCT_E082' })
    await assert.rejects(writeSplitFiles(dir, columns, rowsOf(1), { writer: csvWriter(), filenamePrefix: '-leading' }), { code: 'FCT_E082' })
    await assert.rejects(writeSplitFiles(dir, columns, rowsOf(1), { writer: csvWriter(), filenamePrefix: 'ok', maxRows: 0 }), { code: 'FCT_E082' })
    await assert.rejects(writeSplitFiles(dir, columns, rowsOf(1), { writer: csvWriter(), filenamePrefix: 'ok', maxRows: 1.5 }), { code: 'FCT_E082' })
    await assert.rejects(writeSplitFiles(dir, columns, rowsOf(1), { writer: csvWriter(), filenamePrefix: 'ok', maxBytes: -1 }), { code: 'FCT_E082' })
    assert.deepEqual(readdirSync(dir), [])
  })

  it('calls onRow per row and onProgress every progressEvery rows', async () => {
    const progress: { rows: number; parts: number }[] = []
    let rows = 0
    await writeSplitFiles(dir, columns, rowsOf(5), {
      writer: csvWriter(),
      filenamePrefix: 'progress',
      maxRows: 2,
      progressEvery: 2,
      onRow: () => {
        rows += 1
      },
      onProgress: (p) => {
        progress.push(p)
      },
    })
    assert.equal(rows, 5)
    assert.deepEqual(progress, [
      { rows: 2, parts: 1 },
      { rows: 4, parts: 2 },
    ])
  })
})

describe('csvWriter formatValue', () => {
  it('applies formatValue to values only, not to header labels, and passes the column', () => {
    const seen: string[] = []
    const writer = csvWriter({
      formatValue: (value, column) => {
        seen.push(column.key)
        return value instanceof Date ? 'DATE' : value
      },
    })
    const body = writer.row([new Date(0), 'x'], columns)
    assert.equal(writer.start(columns), 'ID,Name\r\n')
    assert.equal(body, 'DATE,x\r\n')
    assert.deepEqual(seen, ['id', 'name'])
  })

  it('leaves output unchanged when formatValue is not given', () => {
    const writer = csvWriter()
    assert.equal(writer.row([new Date(0), 'x'], columns), `${new Date(0).toISOString()},x\r\n`)
  })
})
