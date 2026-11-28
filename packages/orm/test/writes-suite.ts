/**
 * Race-safe upsert / firstOrCreate / updateOrCreate, change history and dedupe, against one engine.
 * writes.test.ts runs it on SQLite; writes-{mysql,mariadb,postgres}.test.ts run it on real servers.
 */
import { strict as assert } from 'node:assert'
import { beforeEach, it } from 'node:test'
import { createLogger, createRequestContext, isFactoriaError, runWithContext } from '@factoria-js/core'
import type { DatabaseManager, Row, TableBuilder } from '@factoria-js/database'
import { createModelChangesTable, useDatabase } from '../src/index.ts'
import { Account, Credential, Tag } from './fixtures/write-models.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

async function run(db: DatabaseManager, plan: () => void): Promise<void> {
  const before = db.schema.toSQL().length
  plan()
  for (const statement of db.schema.toSQL().slice(before)) await db.rawQuery(statement)
}

async function reset(db: DatabaseManager): Promise<void> {
  for (const table of ['accounts', 'tags', 'credentials', 'model_changes']) await db.rawQuery(`drop table if exists ${db.dialect.quoteIdentifier(table)}`)
  await run(db, () => {
    db.schema.createTable('accounts', (t: TableBuilder) => {
      t.increments('id')
      t.string('code', 40).unique()
      t.string('region', 20)
      t.string('name', 80)
      t.string('pin', 10).nullable()
      t.string('api_token', 64).nullable()
      t.integer('visits').default(0)
      t.timestamptz('created_at')
      t.timestamptz('updated_at')
      t.timestamptz('deleted_at').nullable()
    })
    db.schema.createTable('tags', (t: TableBuilder) => {
      t.increments('id')
      t.string('label', 40)
      t.string('color', 20).nullable()
      t.date('added_on').nullable()
    })
    db.schema.createTable('credentials', (t: TableBuilder) => {
      t.increments('id')
      t.string('label', 40)
      t.string('password', 80)
    })
  })
  await createModelChangesTable(db)
}

function history(db: DatabaseManager, event?: string): Promise<readonly Row[]> {
  let query = db.from('model_changes').where('table_name', 'accounts')
  if (event !== undefined) query = query.where('event', event)
  return query.orderBy('id').get()
}

export interface WritesSuiteOptions {
  readonly db: () => DatabaseManager
  /** Concurrent calls in the race tests (≥ 20). */
  readonly concurrency?: number
  /** PostgreSQL only: the REPEATABLE READ lost-race case (40001 → FCT_E120, retryable). */
  readonly repeatableRead?: boolean
}

export function writesSuite(options: WritesSuiteOptions): void {
  const concurrency = options.concurrency ?? 20
  let logged: Record<string, unknown>[] = []

  beforeEach(async () => {
    const db = options.db()
    logged = []
    const logger = createLogger({ level: 'error', destination: { write: (line) => logged.push(JSON.parse(line) as Record<string, unknown>) } })
    useDatabase(db, { lazyLoading: 'throw', logger })
    await reset(db)
  })

  // ── upsert ──────────────────────────────────────────────────────────────────

  it('upsert inserts new rows and updates only the listed attributes of existing ones', async () => {
    await Account.create({ code: 'A', region: 'eu', name: 'old' })
    const affected = await Account.upsert(
      [
        { code: 'A', region: 'us', name: 'new' },
        { code: 'B', region: 'eu', name: 'bee' },
      ],
      { uniqueBy: ['code'], update: ['name'] },
    )
    assert.ok(affected >= 2, `affected ${affected}`)
    const rows = await Account.query().orderBy('code').get()
    assert.deepEqual(rows.map((row) => [row.code, row.region, row.name]), [['A', 'eu', 'new'], ['B', 'eu', 'bee']])
    assert.ok(rows[0]!.updatedAt instanceof Temporal.Instant)
  })

  it('upsert with update: [] keeps existing rows unchanged (do nothing)', async () => {
    const before = await Account.create({ code: 'A', region: 'eu', name: 'keep' })
    await Account.upsert([{ code: 'A', region: 'us', name: 'ignored' }], { uniqueBy: ['code'], update: [] })
    const after = await Account.findOrFail(before.id)
    assert.equal(after.name, 'keep')
    assert.equal(after.updatedAt.epochMilliseconds, before.updatedAt.epochMilliseconds)
  })

  it('upsert refuses dialects it has no SQL for instead of emitting wrong SQL', async () => {
    const db = options.db()
    const foreign = { from: db.from.bind(db), dialect: { ...db.dialect, name: 'mssql' }, query: db.query.bind(db) }
    await assert.rejects(() => Account.upsert([{ code: 'A', region: 'eu', name: 'x' }], { uniqueBy: ['code'] }, foreign), (error: unknown) => code('FCT_E075')(error) && /mssql/.test((error as Error).message))
    assert.equal(await Account.query().count(), 0)
  })

  // ── firstOrCreate / updateOrCreate ─────────────────────────────────────────

  it('firstOrCreate finds an existing row, else creates lookup + values', async () => {
    const created = await Account.firstOrCreate({ code: 'A', region: 'eu' }, { name: 'first' })
    assert.equal(created.name, 'first')
    assert.equal(created.$exists, true)
    assert.ok(created.createdAt instanceof Temporal.Instant, 'timestamps are set on insert')
    const found = await Account.firstOrCreate({ code: 'A', region: 'eu' }, { name: 'second' })
    assert.equal(found.id, created.id)
    assert.equal(found.name, 'first', 'values are only used when creating')
  })

  it(`${concurrency} concurrent firstOrCreate calls on one lookup make exactly one row and no errors`, async () => {
    const results = await Promise.allSettled(Array.from({ length: concurrency }, (_, index) => Account.firstOrCreate({ code: 'RACE', region: 'eu' }, { name: `caller ${index}` })))
    const failed = results.filter((result) => result.status === 'rejected')
    assert.deepEqual(failed.map((result) => String((result as PromiseRejectedResult).reason)), [])
    const ids = new Set(results.map((result) => (result as PromiseFulfilledResult<Account>).value.id))
    assert.equal(ids.size, 1)
    assert.equal(await Account.query().withTrashed().count(), 1)
  })

  it(`${concurrency} concurrent updateOrCreate calls make one row, each write lands, no errors`, async () => {
    const results = await Promise.allSettled(Array.from({ length: concurrency }, (_, index) => Account.updateOrCreate({ code: 'RACE' }, { region: 'eu', name: `caller ${index}` })))
    assert.deepEqual(results.filter((result) => result.status === 'rejected').map((result) => String((result as PromiseRejectedResult).reason)), [])
    const rows = await Account.query().withTrashed().get()
    assert.equal(rows.length, 1)
    assert.match(rows[0]!.name, /^caller \d+$/)
  })

  it(`${concurrency} concurrent upserts of one key make one row and no errors`, async () => {
    const results = await Promise.allSettled(Array.from({ length: concurrency }, (_, index) => Account.upsert([{ code: 'RACE', region: 'eu', name: `caller ${index}` }], { uniqueBy: ['code'] })))
    assert.deepEqual(results.filter((result) => result.status === 'rejected').map((result) => String((result as PromiseRejectedResult).reason)), [])
    assert.equal(await Account.query().count(), 1)
  })

  it('a unique key held by a row that does not match the whole lookup throws FCT_E120 and changes nothing', async () => {
    const other = await Account.create({ code: 'A', region: 'us', name: 'other' })
    await assert.rejects(() => Account.firstOrCreate({ code: 'A', region: 'eu' }, { name: 'mine' }), code('FCT_E120'))
    await assert.rejects(() => Account.updateOrCreate({ code: 'A', region: 'eu' }, { name: 'mine' }), code('FCT_E120'))
    const kept = await Account.findOrFail(other.id)
    assert.deepEqual([kept.region, kept.name], ['us', 'other'])
    assert.equal(await Account.query().count(), 1)
  })

  it('a soft-deleted row matching the lookup is not reused: FCT_E120 until it is restored', async () => {
    const gone = await Account.create({ code: 'A', region: 'eu', name: 'gone' })
    await gone.delete()
    await assert.rejects(() => Account.firstOrCreate({ code: 'A', region: 'eu' }, { name: 'new' }), (error: unknown) => code('FCT_E120')(error) && /soft-deleted/.test((error as Error).message))
    await gone.restore()
    assert.equal((await Account.firstOrCreate({ code: 'A', region: 'eu' }, { name: 'new' })).id, gone.id)
  })

  it('firstOrCreate inside a transaction survives a conflict and commits', async () => {
    const db = options.db()
    await Account.create({ code: 'A', region: 'us', name: 'other' })
    await db.transaction(async (trx) => {
      await assert.rejects(() => Account.firstOrCreate({ code: 'A', region: 'eu' }, { name: 'x' }, trx), code('FCT_E120'))
      await Account.firstOrCreate({ code: 'B', region: 'eu' }, { name: 'bee' }, trx)
    })
    assert.equal(await Account.query().count(), 2)
  })

  // ── change history ───────────────────────────────────────────────────────────

  it('history records create, update, delete and restore per changed column, with the actor', async () => {
    const ctx = createRequestContext()
    ctx.locals.set(Symbol.for('factoria.context.actor'), { id: 42, type: 'user' })
    await runWithContext(ctx, async () => {
      const account = await Account.create({ code: 'A', region: 'eu', name: 'ann' })
      account.name = 'Ann'
      await account.save()
      await account.delete()
      await account.restore()
    })
    const rows = await history(options.db())
    const events = [...new Set(rows.map((row) => row.event))]
    assert.deepEqual(events, ['create', 'update', 'delete', 'restore'])
    const rename = rows.find((row) => row.event === 'update' && row.column_name === 'name')!
    assert.deepEqual([rename.old_value, rename.new_value], ['"ann"', '"Ann"'])
    assert.ok(rows.every((row) => row.actor_id === '42' && row.actor_type === 'user'))
    assert.ok(rows.every((row) => row.record_id !== null && row.changed_at instanceof Temporal.Instant))
  })

  it('history covers bulk query().update() with per-row old values, read before the write', async () => {
    const a = await Account.create({ code: 'A', region: 'eu', name: 'a' })
    const b = await Account.create({ code: 'B', region: 'eu', name: 'b' })
    await Account.create({ code: 'C', region: 'us', name: 'c' })
    assert.equal(await Account.query().where('region', 'eu').update({ name: 'renamed' }), 2)
    const rows = await history(options.db(), 'bulkUpdate')
    assert.deepEqual(rows.map((row) => [row.record_id, row.column_name, row.old_value, row.new_value]), [
      [String(a.id), 'name', '"a"', '"renamed"'],
      [String(b.id), 'name', '"b"', '"renamed"'],
    ])
  })

  it('a bulk update above the limit records one summary entry instead of per-row entries', async () => {
    for (let index = 0; index < 7; index++) await Account.create({ code: `K${index}`, region: 'eu', name: 'x' })
    assert.equal(await Account.query().where('region', 'eu').update({ name: 'y' }), 7)
    const rows = await history(options.db(), 'bulkUpdate')
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.record_id, null)
    assert.deepEqual(JSON.parse(String(rows[0]!.new_value)), { rows: 7, values: { name: 'y' } })
  })

  it('history redacts listed and secret-looking attributes', async () => {
    const account = await Account.create({ code: 'A', region: 'eu', name: 'a', pin: '1234', apiToken: 'tok-1' })
    account.pin = '9999'
    account.apiToken = 'tok-2'
    await account.save()
    await Account.query().where('code', 'A').update({ pin: '0000' })
    const rows = (await history(options.db())).filter((row) => row.column_name === 'pin' || row.column_name === 'api_token')
    assert.ok(rows.length >= 5, `got ${rows.length} entries`)
    for (const row of rows) {
      for (const value of [row.old_value, row.new_value]) assert.ok(value === null || value === '"[REDACTED]"', `leaked ${String(value)}`)
    }
    const text = JSON.stringify(await history(options.db()))
    for (const secret of ['1234', '9999', '0000', 'tok-1', 'tok-2']) assert.ok(!text.includes(secret), `history contains ${secret}`)
  })

  it('a broken history table never fails the write: it is logged as FCT_E121', async () => {
    const db = options.db()
    await db.rawQuery(`drop table ${db.dialect.quoteIdentifier('model_changes')}`)
    const account = await Account.create({ code: 'A', region: 'eu', name: 'a' })
    account.name = 'b'
    await account.save()
    assert.equal(await Account.query().where('region', 'eu').update({ name: 'c' }), 1)
    await db.transaction(async (trx) => {
      const inside = await Account.query(trx).firstOrFail()
      inside.name = 'd'
      await inside.save(trx)
    })
    assert.equal((await Account.findOrFail(account.id)).name, 'd', 'every write was kept, also inside the transaction')
    assert.ok(logged.length >= 3 && logged.every((entry) => entry.code === 'FCT_E121'), JSON.stringify(logged))
  })

  // ── dedupe ───────────────────────────────────────────────────────────────────

  it('dedupe keeps one row per key, soft-deletes the others, and restoreDeduped brings back exactly those', async () => {
    const keepA = await Account.create({ code: 'a1', region: 'eu', name: 'dup' })
    const loseA = await Account.create({ code: 'a2', region: 'eu', name: 'dup' })
    const loseB = await Account.create({ code: 'a3', region: 'eu', name: 'dup' })
    const keepB = await Account.create({ code: 'b1', region: 'us', name: 'dup' })
    const unique = await Account.create({ code: 'c1', region: 'eu', name: 'other' })
    // Already deleted before dedupe: dedupe must not touch it, and restore must not bring it back.
    const earlier = await Account.create({ code: 'a4', region: 'eu', name: 'dup' })
    await earlier.delete()

    assert.deepEqual(await Account.dedupe({ by: ['region', 'name'], dryRun: true }), { groups: 1, removed: 2, tag: undefined })
    assert.equal(await Account.query().count(), 5, 'a dry run writes nothing')

    const result = await Account.dedupe({ by: ['region', 'name'], keep: 'min', chunkSize: 1 })
    assert.deepEqual([result.groups, result.removed], [1, 2])
    assert.equal(typeof result.tag, 'string')
    assert.deepEqual((await Account.query().orderBy('id').get()).map((row) => row.id), [keepA.id, keepB.id, unique.id])

    assert.equal(await Account.restoreDeduped(result.tag!), 2)
    assert.deepEqual((await Account.query().orderBy('id').get()).map((row) => row.id), [keepA.id, loseA.id, loseB.id, keepB.id, unique.id])
    assert.equal((await Account.query().onlyTrashed().get()).map((row) => row.id).join(), String(earlier.id))
    assert.equal(await Account.restoreDeduped(result.tag!), 0, 'a second restore changes nothing')
  })

  it("dedupe keep: 'max' keeps the highest primary key", async () => {
    await Account.create({ code: 'a1', region: 'eu', name: 'dup' })
    const newest = await Account.create({ code: 'a2', region: 'eu', name: 'dup' })
    await Account.dedupe({ by: ['region', 'name'], keep: 'max' })
    assert.deepEqual((await Account.query().get()).map((row) => row.id), [newest.id])
  })

  it('dedupe on a model without soft deletes refuses unless force, and force can be restored from the snapshot', async () => {
    const red = await Tag.create({ label: 'x', color: 'red', addedOn: Temporal.PlainDate.from('2026-01-02') })
    const blue = await Tag.create({ label: 'x', color: 'blue', addedOn: Temporal.PlainDate.from('2026-03-04') })
    await Tag.create({ label: 'y', color: null, addedOn: null })
    await assert.rejects(() => Tag.dedupe({ by: ['label'] }), (error: unknown) => code('FCT_E082')(error) && /force/.test((error as Error).message))
    assert.deepEqual(await Tag.dedupe({ by: ['label'], dryRun: true }), { groups: 1, removed: 1, tag: undefined })

    const result = await Tag.dedupe({ by: ['label'], force: true })
    assert.equal(result.removed, 1)
    assert.equal(await Tag.find(blue.id), undefined)
    assert.equal(await Tag.restoreDeduped(result.tag!), 1)
    const back = await Tag.findOrFail(blue.id)
    assert.deepEqual([back.label, back.color, back.addedOn?.toString()], ['x', 'blue', '2026-03-04'])
    assert.equal((await Tag.findOrFail(red.id)).color, 'red')
  })

  it('dedupe never treats rows with a null key as duplicates', async () => {
    await Tag.create({ label: 'x', color: null, addedOn: null })
    await Tag.create({ label: 'x', color: null, addedOn: null })
    assert.deepEqual(await Tag.dedupe({ by: ['label', 'color'], force: true }), { groups: 0, removed: 0, tag: undefined })
  })

  it('firstOrCreate losing a race under REPEATABLE READ throws a retryable FCT_E120, not a raw engine error', { skip: options.repeatableRead !== true && 'PostgreSQL only' }, async () => {
    const db = options.db()
    // The snapshot is taken before the other transaction commits, so its row is invisible here.
    const trx = await db.transaction()
    try {
      await trx.rawQuery('set transaction isolation level repeatable read')
      await Account.query(trx).where('code', 'R').first()
      await Account.create({ code: 'R', region: 'eu', name: 'winner' })
      await assert.rejects(
        () => Account.firstOrCreate({ code: 'R', region: 'eu' }, { name: 'loser' }, trx),
        (error: unknown) => code('FCT_E120')(error) && (error as { meta: Record<string, unknown> }).meta.retryable === true && /REPEATABLE READ/.test((error as Error).message),
      )
    } finally {
      await trx.rollback().catch(() => undefined)
    }
    // Outside that snapshot the winner is found.
    assert.equal((await Account.firstOrCreate({ code: 'R', region: 'eu' }, { name: 'again' })).name, 'winner')
  })

  it('a hard dedupe never copies secrets into the history table without snapshotSensitive', async () => {
    await Credential.create({ label: 'x', password: 'hunter2' })
    const loser = await Credential.create({ label: 'x', password: 's3cret-pass' })
    await assert.rejects(() => Credential.dedupe({ by: ['label'], force: true }), (error: unknown) => code('FCT_E082')(error) && /password/.test((error as Error).message) && /snapshotSensitive/.test((error as Error).message))
    assert.ok(await Credential.find(loser.id), 'nothing was deleted')
    const leaked = await options.db().from('model_changes').where('table_name', 'credentials').get()
    assert.equal(leaked.length, 0, 'no snapshot was written')
    // A dry run is still allowed: it writes nothing.
    assert.deepEqual(await Credential.dedupe({ by: ['label'], dryRun: true }), { groups: 1, removed: 1, tag: undefined })
    // The explicit opt-in keeps the previous behaviour, and restore still works.
    const result = await Credential.dedupe({ by: ['label'], force: true, snapshotSensitive: true })
    assert.equal(result.removed, 1)
    assert.equal(await Credential.restoreDeduped(result.tag!), 1)
    assert.equal((await Credential.findOrFail(loser.id)).password, 's3cret-pass')
  })
}
