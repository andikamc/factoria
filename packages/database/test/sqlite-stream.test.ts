import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '../src/index.ts'
import type { DatabaseManager } from '../src/index.ts'

const ROWS = 200_000

describe('sqlite stream(): incremental', () => {
  let db: DatabaseManager

  before(async () => {
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    await db.rawQuery('create table big (id integer primary key, label text not null)')
    // A recursive CTE fills the table inside SQLite, without building 200k bindings in JS.
    await db.rawQuery(`insert into big (id, label) with recursive n(i) as (select 1 union all select i + 1 from n where i < ${ROWS}) select i, 'row-' || i from n`)
  })
  after(async () => {
    await db.close()
  })

  it('yields the first row before the result is materialized, and other queries interleave between batches', async () => {
    let first: number | undefined
    let queuedSettled = false
    let queued: Promise<unknown> | undefined
    let count = 0
    let last = 0
    for await (const row of db.stream<{ id: number; label: string }>('select id, label from big order by id')) {
      count++
      if (first === undefined) {
        first = row.id
        // Issued from inside the loop: the stream gives the connection back between batches, so this runs
        // long before the stream ends (1.1.x held the connection for the whole stream).
        queued = db.rawQuery('select count(*) as n from big').then((result) => {
          queuedSettled = true
          return result
        })
      }
      if (count === 1000) {
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(queuedSettled, true, 'the query issued during the stream already ran')
      }
      assert.equal(row.id, last + 1, 'rows arrive in order')
      last = row.id
    }
    assert.equal(first, 1)
    assert.equal(count, ROWS)
    const result = (await queued) as { rows: readonly { n: number }[] }
    assert.equal(result.rows[0]!.n, ROWS)
  })

  it('keeps retained heap bounded while streaming 200k rows', async () => {
    // Collect garbage before each sample, so only memory the open stream RETAINS counts (raw heapUsed also holds
    // not-yet-collected rows, which varies with load). `--expose-gc` is set at run time; no CLI flag needed.
    setFlagsFromString('--expose-gc')
    const gc = runInNewContext('gc') as () => void
    gc()
    const baseline = process.memoryUsage().heapUsed
    let peak = 0
    let count = 0
    for await (const row of db.stream<{ id: number; label: string }>('select id, label from big')) {
      void row
      if (++count % 50_000 === 0) {
        gc()
        peak = Math.max(peak, process.memoryUsage().heapUsed - baseline)
      }
    }
    assert.equal(count, ROWS)
    // Measured through this driver: materializing these rows retains ~43 MB, the stream ~0.1 MB.
    assert.ok(peak < 5 * 1024 * 1024, `the open stream retained ${(peak / 1024 / 1024).toFixed(1)} MB`)
  })

  it('stopping early (break → return()) frees the connection for the next query', async () => {
    let taken = 0
    for await (const row of db.stream<{ id: number }>('select id from big where id > ? order by id', [100])) {
      assert.equal(row.id, 101 + taken)
      if (++taken === 5) break
    }
    for (let i = 0; i < 5; i++) assert.equal((await db.rawQuery<{ n: number }>('select count(*) as n from big')).rows[0]!.n, ROWS)
  })

  it('an abort ends the stream with the reason and frees the connection', async () => {
    const controller = new AbortController()
    const reason = new Error('client went away')
    let seen = 0
    await assert.rejects(
      (async () => {
        for await (const row of db.stream('select id from big', [], { signal: controller.signal })) {
          void row
          if (++seen === 10) controller.abort(reason)
        }
      })(),
      (error) => error === reason,
    )
    assert.equal(seen, 10)
    assert.equal((await db.rawQuery<{ n: number }>('select count(*) as n from big')).rows[0]!.n, ROWS)
  })

  it('converts values (booleans, big integers) as query() does', async () => {
    await db.rawQuery('create table typed (id integer primary key, flag boolean not null, big integer not null)')
    await db.rawQuery('insert into typed values (1, 1, 9007199254740993), (2, 0, 7)')
    const streamed: unknown[] = []
    for await (const row of db.stream('select flag, big from typed order by id')) streamed.push({ ...row })
    const queried = (await db.rawQuery('select flag, big from typed order by id')).rows.map((row) => ({ ...row }))
    assert.deepEqual(streamed, queried)
    assert.deepEqual(streamed, [{ flag: true, big: 9007199254740993n }, { flag: false, big: 7 }])
  })

  it('a stream in a transaction is incremental, sees its writes, and lets its queries run between batches', async () => {
    await db.transaction(async (trx) => {
      await trx.rawQuery("insert into big (id, label) values (0, 'in-trx')")
      let count = 0
      let pending: Promise<unknown> | undefined
      let settled = false
      for await (const row of trx.stream<{ id: number }>('select id from big order by id')) {
        if (count++ === 0) {
          assert.equal(row.id, 0, 'the stream sees the transaction’s own uncommitted row')
          pending = trx.rawQuery('select 1 as one').then(() => {
            settled = true
          })
        }
        if (count === 1000) {
          await new Promise((resolve) => setImmediate(resolve))
          assert.equal(settled, true, 'a query of the same transaction ran between batches')
          break
        }
      }
      await pending
      await trx.rawQuery('delete from big where id = 0')
    })
    // The connection queue is free again after the transaction.
    assert.equal((await db.rawQuery<{ n: number }>('select count(*) as n from big')).rows[0]!.n, ROWS)
  })

  it('a query error surfaces as FCT_E071 and frees the connection', async () => {
    await assert.rejects(async () => {
      for await (const row of db.stream('select nope from big')) void row
    }, { code: 'FCT_E071' })
    assert.equal((await db.rawQuery<{ one: number }>('select 1 as one')).rows[0]!.one, 1)
  })
})
