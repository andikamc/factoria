import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { randomUUID } from 'node:crypto'
import { summarizeQueries } from '../src/index.ts'
import type { InspectorEntry } from '../src/index.ts'

const query = (sql: string, durationMs: number, requestId: string): InspectorEntry => ({
  id: randomUUID(),
  type: 'query',
  at: Date.now(),
  requestId,
  data: { connection: 'main', sql, durationMs },
})

describe('summarizeQueries', () => {
  it('groups one request\'s repeated SQL shapes and flags them as suspect', () => {
    const requestId = 'r1'
    const entries = [
      query('select * from users where id = 1', 12.5, requestId),
      query('select * from users where id = 2', 8.1, requestId),
      query('select * from users where id = 3', 9.4, requestId),
      query('select * from users where id = 4', 7.7, requestId),
      query('select count(*) from orders', 3.2, requestId),
    ]
    const summaries = summarizeQueries(entries)
    assert.equal(summaries.length, 2)
    assert.equal(summaries[0]!.fingerprint, 'select * from users where id = ?')
    assert.equal(summaries[0]!.count, 4)
    assert.equal(summaries[0]!.suspect, true)
    assert.equal(summaries[0]!.totalDurationMs, 37.7)
    assert.equal(summaries[0]!.maxDurationMs, 12.5)
    assert.equal(summaries[1]!.suspect, false)
  })

  it('normalises literals and in-lists, and keeps requests apart', () => {
    const entries = [
      query("select * from logs where name = 'a' and n in (1, 2)", 1, 'r1'),
      query("select * from logs where name = 'b' and n in (3, 4, 5)", 1, 'r1'),
      query("select * from logs where name = 'c' and n in (6)", 1, 'r1'),
      query("select * from logs where name = 'd' and n in (7, 8)", 1, 'r2'),
    ]
    const summaries = summarizeQueries(entries)
    assert.equal(summaries.length, 2)
    assert.equal(summaries[0]!.requestId, 'r1')
    assert.equal(summaries[0]!.count, 3)
    assert.equal(summaries[0]!.suspect, true)
    assert.equal(summaries[1]!.requestId, 'r2')
    assert.equal(summaries[1]!.suspect, false)
  })

  it('does not flag a shape below the threshold', () => {
    const entries = [query('select 1', 1, 'r'), query('select 2', 1, 'r')]
    assert.deepEqual(summarizeQueries(entries).map((summary) => summary.suspect), [false])
  })
})
