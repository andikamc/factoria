import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { createWorkbook, readWorkbook, validateWorkbook } from '../src/index.ts'
import type { SheetRow } from '../src/index.ts'
import { cleanup, tempFile } from './helpers.ts'

after(cleanup)

const rowsOf = async (path: string): Promise<SheetRow[]> => {
  const rows: SheetRow[] = []
  for await (const row of readWorkbook(path)) rows.push(row)
  return rows
}

describe('column as', () => {
  it('writes numeric strings as numbers, including decimals and negatives', async () => {
    const path = tempFile('as-number.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Numbers', { columns: [{ key: 'amount', as: 'number' }] })
    await sheet.addRow({ amount: '42' })
    await sheet.addRow({ amount: '-0.25' })
    await sheet.addRow({ amount: '0' })
    await book.close()
    const rows = await rowsOf(path)
    assert.deepEqual(
      rows.map((row) => (Array.isArray(row.values) ? row.values[0] : undefined)),
      [42, -0.25, 0],
    )
  })

  it('keeps a string with leading zeros as text', async () => {
    const path = tempFile('as-leading-zero.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Codes', { columns: [{ key: 'code', as: 'number' }] })
    await sheet.addRow({ code: '007' })
    await book.close()
    const [row] = await rowsOf(path)
    assert.deepEqual(row!.values, ['007'])
  })

  it('keeps a number string with more than 15 significant digits as text', async () => {
    const path = tempFile('as-long-digits.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Long', { columns: [{ key: 'id', as: 'number' }] })
    await sheet.addRow({ id: '12345678901234567890' })
    await book.close()
    const [row] = await rowsOf(path)
    assert.deepEqual(row!.values, ['12345678901234567890'])
  })

  it('writes a valid YYYY-MM-DD string as a date and keeps 2026-02-31 as text', async () => {
    const path = tempFile('as-date.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Dates', { columns: [{ key: 'day', as: 'date' }] })
    await sheet.addRow({ day: '2026-02-28' })
    await sheet.addRow({ day: '2026-02-31' })
    await book.close()
    const [valid, invalid] = await rowsOf(path)
    assert.deepEqual(valid!.values, [new Date('2026-02-28T00:00:00Z')])
    assert.deepEqual(invalid!.values, ['2026-02-31'])
  })

  it('writes a valid datetime string, with a space or a T, as a date-time cell', async () => {
    const path = tempFile('as-datetime.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Times', { columns: [{ key: 'at', as: 'datetime' }] })
    await sheet.addRow({ at: '2026-02-28 08:15:30' })
    await sheet.addRow({ at: '2026-02-28T08:15:30' })
    await sheet.addRow({ at: '2026-02-28T25:00:00' })
    await book.close()
    const [spaced, tee, bad] = await rowsOf(path)
    assert.deepEqual(spaced!.values, [new Date('2026-02-28T08:15:30Z')])
    assert.deepEqual(tee!.values, [new Date('2026-02-28T08:15:30Z')])
    assert.deepEqual(bad!.values, ['2026-02-28T25:00:00'])
  })

  it('leaves non-string values untouched', async () => {
    const path = tempFile('as-non-string.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Mixed', {
      columns: [
        { key: 'amount', as: 'number' },
        { key: 'day', as: 'date' },
      ],
    })
    await sheet.addRow({ amount: 42, day: new Date('2026-02-28T00:00:00Z') })
    await book.close()
    const [row] = await rowsOf(path)
    assert.deepEqual(row!.values, [42, new Date('2026-02-28T00:00:00Z')])
  })

  it('without as, a numeric or date string stays text', async () => {
    const path = tempFile('as-absent.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Plain', { columns: [{ key: 'n' }, { key: 'd' }] })
    await sheet.addRow({ n: '42', d: '2026-02-28' })
    await book.close()
    const [row] = await rowsOf(path)
    assert.deepEqual(row!.values, ['42', '2026-02-28'])
  })

  it('auto applies number rules, then ISO date and datetime, keeping anything else as text', async () => {
    const path = tempFile('as-auto.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Auto', {
      columns: [
        { key: 'v', as: 'auto' },
      ],
    })
    await sheet.addRow({ v: '42' })
    await sheet.addRow({ v: '-0.25' })
    await sheet.addRow({ v: '007' })
    await sheet.addRow({ v: '12345678901234567890' })
    await sheet.addRow({ v: '2026-02-28' })
    await sheet.addRow({ v: '2026-02-31' })
    await sheet.addRow({ v: '2026-02-28 08:15:30' })
    await sheet.addRow({ v: '2026-02-28T08:15:30' })
    await sheet.addRow({ v: 'hello' })
    await book.close()
    const rows = await rowsOf(path)
    assert.deepEqual(
      rows.map((row) => (Array.isArray(row.values) ? row.values[0] : undefined)),
      [
        42,
        -0.25,
        '007',
        '12345678901234567890',
        new Date('2026-02-28T00:00:00Z'),
        '2026-02-31',
        new Date('2026-02-28T08:15:30Z'),
        new Date('2026-02-28T08:15:30Z'),
        'hello',
      ],
    )
  })

  it('sheet as types every column by default, and a column as wins over it', async () => {
    const path = tempFile('as-sheet-default.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Defaults', {
      as: 'auto',
      columns: [
        { key: 'code', header: 'Code', as: 'text' },
        { key: 'amount', header: 'Amount' },
        { key: 'day', header: 'Day' },
      ],
    })
    await sheet.addRow({ code: '000288', amount: '42', day: '2026-11-01' })
    await book.close()
    const rows = await rowsOf(path)
    assert.deepEqual(rows[0]!.values, ['Code', 'Amount', 'Day'])
    assert.deepEqual(rows[1]!.values, ['000288', 42, new Date('2026-11-01T00:00:00Z')])
  })

  it('sheet as date types other columns as date, and a column with its own number wins', async () => {
    const path = tempFile('as-sheet-date.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Dates', {
      as: 'date',
      columns: [
        { key: 'day', header: 'Day' },
        { key: 'qty', header: 'Qty', as: 'number' },
      ],
    })
    await sheet.addRow({ day: '2026-11-01', qty: '42' })
    await book.close()
    const [, row] = await rowsOf(path)
    assert.deepEqual(row!.values, [new Date('2026-11-01T00:00:00Z'), 42])
  })

  it('column as text keeps 000288, 2026-11-01 and 42 as text under a sheet as auto', async () => {
    const path = tempFile('as-text-override.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Text', {
      as: 'auto',
      columns: [{ key: 'a', as: 'text' }, { key: 'b', as: 'text' }, { key: 'c', as: 'text' }],
    })
    await sheet.addRow({ a: '000288', b: '2026-11-01', c: '42' })
    await book.close()
    const [row] = await rowsOf(path)
    assert.deepEqual(row!.values, ['000288', '2026-11-01', '42'])
  })

  it('header cells stay text under a sheet as auto', async () => {
    const path = tempFile('as-header-text.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Headers', { as: 'number', columns: [{ key: 'n', header: '42' }] })
    await sheet.addRow({ n: '7' })
    await book.close()
    const [header, data] = await rowsOf(path)
    assert.deepEqual(header!.values, ['42'])
    assert.deepEqual(data!.values, [7])
  })

  it('without sheet or column as, strings stay text (regression)', async () => {
    const path = tempFile('as-none-regression.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('None', { columns: [{ key: 'n' }, { key: 'd' }] })
    await sheet.addRow({ n: '42', d: '2026-11-01' })
    await book.close()
    const [row] = await rowsOf(path)
    assert.deepEqual(row!.values, ['42', '2026-11-01'])
  })

  it('a workbook with sheet and column as passes validateWorkbook', async () => {
    const path = tempFile('as-validate.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Valid', { as: 'auto', columns: [{ key: 'a', header: 'A' }, { key: 'b', as: 'text' }] })
    await sheet.addRow({ a: '42', b: '000288' })
    await book.close()
    const result = await validateWorkbook(path)
    assert.equal(result.ok, true, JSON.stringify(result.issues ?? result))
  })
})
