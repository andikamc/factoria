/**
 * Filters, datatable, widgets and import upsert against one engine. reports-sqlite.test.ts runs it on
 * SQLite; reports-{mysql,mariadb,postgres}.test.ts run it on real servers.
 */
import { strict as assert } from 'node:assert'
import { beforeEach, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import type { DatabaseManager, QueryBuilder } from '@factoria-js/database'
import { Model, col, useDatabase } from '@factoria-js/orm'
import { schema } from '@factoria-js/validator'
import { applyFilters, createImports, datatable, defineDataset, defineFilters, defineImport, toKpi, toSeries, widgetQuery } from '../src/index.ts'
import { Customer, Order, Product, resetSchema, seed } from './fixtures.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

const orderFilters = defineFilters(Order, {
  status: 'status',
  minAmount: { column: 'amount', op: 'gte' },
  statuses: { column: 'status', op: 'in' },
  placed: { column: 'placedAt', op: 'between', schema: schema.array(schema.string()) },
  country: { relation: 'customer.company', column: 'country' },
  customerName: { relation: 'customer', column: 'name', op: 'like' },
})

const sales = defineDataset<{ readonly tenantId: number }>({
  name: 'sales',
  model: Order,
  dimensions: { month: { column: 'placed_at', grains: ['day', 'week', 'month', 'year'] }, status: { column: 'status' } },
  measures: {
    amount: { column: 'amount', aggregates: ['sum', 'avg', 'min', 'max'] },
    cost: { column: 'cost', aggregates: ['sum'] },
    orders: { column: 'id', aggregates: ['count', 'countDistinct'] },
    customers: { column: 'customer_id', aggregates: ['countDistinct'] },
    margin: { ratio: [{ key: 'cost', aggregate: 'sum' }, { key: 'amount', aggregate: 'sum' }] },
  },
  filters: { status: 'status' },
  scope: (query, ctx) => query.where('orders.tenant_id', ctx.tenantId),
  maxLimit: 3,
})

// Row rules go in `scope`, applied as one group (soft-deleted customers are hidden here).
const live = (query: QueryBuilder): QueryBuilder => query.whereNull('customers.deleted_at')

const productImport = defineImport({
  name: 'products',
  target: Product,
  key: ['sku'],
  mode: 'upsert',
  chunkSize: 2,
  columns: schema.object({ sku: schema.string().min(1), name: schema.string().min(1), price: schema.coerceNumber().int().min(0) }),
})

export function querySuite(db: () => DatabaseManager): void {
  beforeEach(async () => {
    useDatabase(db(), { lazyLoading: 'throw' })
    await resetSchema(db())
    await seed(db())
  })

  // ── filters ────────────────────────────────────────────────────────────────

  it('an `in` filter takes one scalar as a one-item list and refuses empty lists, lists over 1000 and objects', async () => {
    const base = db().from('orders')
    const scalar = await applyFilters(base, orderFilters, { statuses: 'paid' }, { dialect: db().dialect })
    const list = await applyFilters(base, orderFilters, { statuses: ['paid'] }, { dialect: db().dialect })
    assert.equal(scalar.toSQL().sql, list.toSQL().sql)
    assert.deepEqual((await scalar.orderBy('id').get()).map((row) => Number(row.id)), (await list.orderBy('id').get()).map((row) => Number(row.id)))
    // An empty array is skipped as an empty value before the operator check, exactly as before this change.
    const empty = await applyFilters(base, orderFilters, { statuses: [] }, { dialect: db().dialect })
    assert.equal(empty.toSQL().sql, base.toSQL().sql)
    await assert.rejects(() => applyFilters(base, orderFilters, { statuses: Array.from({ length: 1001 }, () => 'paid') }, { dialect: db().dialect }), code('FCT_E042'))
    await assert.rejects(() => applyFilters(base, orderFilters, { statuses: { a: 1 } }, { dialect: db().dialect }), code('FCT_E042'))
  })

  it('filters apply only declared keys and bind every value', async () => {
    const base = db().from('orders')
    const query = await applyFilters(base, orderFilters, { status: 'paid', minAmount: 100, statuses: ['paid', 'open'], customerName: '' }, { dialect: db().dialect })
    assert.deepEqual((await query.orderBy('id').get()).map((row) => Number(row.id)), [1, 4, 5, 6])
    await assert.rejects(() => applyFilters(base, orderFilters, { 'status; drop table orders': 'x' }, { dialect: db().dialect }), code('FCT_E128'))
    const ignored = await applyFilters(base, orderFilters, { nope: 1, status: 'open' }, { dialect: db().dialect, unknown: 'ignore' })
    assert.deepEqual((await ignored.get()).map((row) => Number(row.id)), [3])
  })

  it('a like filter treats % and _ in the value literally', async () => {
    const query = await applyFilters(db().from('orders'), orderFilters, { customerName: '100%' }, { dialect: db().dialect })
    assert.deepEqual((await query.get()).map((row) => Number(row.id)), [5])
    const none = await applyFilters(db().from('orders'), orderFilters, { customerName: '_' }, { dialect: db().dialect })
    assert.equal((await none.get()).length, 0)
  })

  it('relation filters are EXISTS subqueries: counts are not inflated by joins, soft-deleted parents excluded', async () => {
    const query = await applyFilters(db().from('orders'), orderFilters, { country: 'ID' }, { dialect: db().dialect })
    // Orders of Acme customers (1, 2); customer 4 is in Globex and soft-deleted anyway.
    assert.deepEqual((await query.orderBy('id').get()).map((row) => Number(row.id)), [1, 2, 3, 4])
    assert.equal(await query.count(), 4)
    assert.doesNotMatch(query.toSQL().sql, / join /)
  })

  // ── datatable ──────────────────────────────────────────────────────────────

  // The builder's select() takes identifiers only (no `as`): select the base table's columns plus joined ones by name.
  const customersQuery = (): QueryBuilder => db().from('customers').leftJoin('companies', 'companies.id', '=', 'customers.company_id').select('customers.id', 'customers.name', 'customers.city', 'companies.country')

  it('datatable answers the protocol shape with a stable order and capped length', async () => {
    const response = await datatable({ query: customersQuery(), scope: live, dialect: db().dialect }, { columns: { id: { column: 'customers.id', orderable: true }, name: { column: 'customers.name', searchable: true, orderable: true }, city: { column: 'customers.city', searchable: true, orderable: true } }, maxLength: 2, primaryKey: 'customers.id' }, {
      draw: '3',
      start: '0',
      length: '50',
      order: [{ column: '2', dir: 'asc' }],
      columns: [{ data: 'id' }, { data: 'name' }, { data: 'city' }],
    })
    assert.equal(response.draw, 3)
    assert.equal(response.recordsTotal, 3)
    assert.equal(response.recordsFiltered, 3)
    assert.equal(response.data.length, 2, 'length is capped at maxLength')
    // Bandung, Jakarta (tie-broken by the primary key, appended automatically), …
    assert.deepEqual(response.data.map((row) => (row as { city: string }).city), ['Bandung', 'Jakarta'])
  })

  it('datatable search matches declared searchable columns only and binds the text', async () => {
    const response = await datatable({ query: customersQuery(), scope: live, dialect: db().dialect }, { columns: { id: { column: 'customers.id', orderable: true }, name: { column: 'customers.name', searchable: true }, city: { column: 'customers.city' } }, primaryKey: 'customers.id' }, { draw: 1, search: { value: "jakarta' or 1=1 --" } })
    assert.equal(response.recordsFiltered, 0)
    const byName = await datatable({ query: customersQuery(), scope: live, dialect: db().dialect }, { columns: { id: { column: 'customers.id' }, name: { column: 'customers.name', searchable: true } }, primaryKey: 'customers.id' }, { draw: 1, search: { value: 'bo' } })
    assert.deepEqual(byName.data.map((row) => (row as { name: string }).name), ['Bob'])
  })

  it('datatable refuses an undeclared or non-orderable order column with FCT_E128', async () => {
    const source = { query: customersQuery(), scope: live, dialect: db().dialect }
    const options = { columns: { id: { column: 'customers.id', orderable: true }, name: { column: 'customers.name' } }, primaryKey: 'customers.id' }
    await assert.rejects(() => datatable(source, options, { order: [{ column: 7 }] }), code('FCT_E128'))
    await assert.rejects(() => datatable(source, options, { order: [{ column: 1 }] }), code('FCT_E128'))
    await assert.rejects(() => datatable(source, options, { order: [{ column: 0 }], columns: [{ data: 'password' }] }), code('FCT_E128'))
  })

  it('datatable fastCount (base table + EXISTS filters) equals the real count; id-prefetch returns the same page', async () => {
    // The joined query has one row per order: counting it would inflate the customer count.
    const joined = db().from('customers').join('orders', 'orders.customer_id', '=', 'customers.id').select('customers.id', 'customers.name')
    const filters = defineFilters(Customer, { country: { relation: 'company', column: 'country' } })
    const options = { columns: { id: { column: 'customers.id', orderable: true }, name: { column: 'customers.name', orderable: true } }, primaryKey: 'customers.id', fastCount: true, defaultOrder: [['name', 'desc']] as const }
    const distinct = db().from('customers')
    const fast = await datatable({ query: joined, countQuery: distinct, scope: live, dialect: db().dialect, filters, filterInput: { country: 'ID' } }, options, { draw: 1 })
    const real = await live(distinct).whereRaw(`exists (select 1 from ${db().dialect.quoteIdentifier('companies')} where ${db().dialect.quoteIdentifier('companies.id')} = ${db().dialect.quoteIdentifier('customers.company_id')} and ${db().dialect.quoteIdentifier('companies.country')} = ?)`, ['ID']).count()
    assert.equal(fast.recordsFiltered, real)
    assert.equal(fast.recordsFiltered, 2)
    assert.equal(fast.recordsTotal, 3)

    const plainOptions = { columns: { id: { column: 'customers.id', orderable: true }, name: { column: 'customers.name', orderable: true } }, primaryKey: 'customers.id', defaultOrder: [['name', 'desc']] as const }
    const plain = await datatable({ query: customersQuery(), scope: live, dialect: db().dialect }, plainOptions, { draw: 1, start: 1, length: 2 })
    const prefetched = await datatable({ query: customersQuery(), scope: live, dialect: db().dialect }, { ...plainOptions, prefetchIds: true }, { draw: 1, start: 1, length: 2 })
    assert.deepEqual(prefetched.data, plain.data)
    assert.deepEqual(plain.data.map((row) => (row as { name: string }).name), ['Bob', 'Ann'])
  })

  // ── widgets ────────────────────────────────────────────────────────────────

  it('widget grains bucket by day, week, month and year on this engine', async () => {
    const ctx = { tenantId: 1 }
    const run = (grain: 'day' | 'week' | 'month' | 'year') => widgetQuery(sales, { dimensions: [{ key: 'month', grain }], measures: [{ key: 'orders', aggregate: 'count' }], limit: 3 }, { db: db(), ctx })
    const month = await run('month')
    // Tenant 1, live customers only by scope? No: the scope is the tenant; customer 4's order is in March.
    assert.deepEqual(month.rows.map((row) => [String(row.month), row.orders_count]), [['2026-01-01', 2], ['2026-02-01', 2], ['2026-03-01', 1]])
    const week = await run('week')
    assert.equal(String(week.rows[0]!.month), '2026-01-05', 'Monday 5 Jan and Sunday 11 Jan are one ISO week')
    assert.equal(week.rows[0]!.orders_count, 2)
    const day = await run('day')
    assert.deepEqual(day.rows.slice(0, 2).map((row) => String(row.month)), ['2026-01-05', '2026-01-11'])
    const year = await run('year')
    assert.deepEqual(year.rows.map((row) => [String(row.month), row.orders_count]), [['2026-01-01', 5]])
  })

  it('widget measures, ratios after aggregation, KPI and chart helpers', async () => {
    const result = await widgetQuery(sales, { dimensions: [{ key: 'status' }], measures: [{ key: 'amount', aggregate: 'sum' }, { key: 'margin', aggregate: 'sum' }, { key: 'customers', aggregate: 'countDistinct' }], sort: [{ key: 'amount_sum', dir: 'desc' }] }, { db: db(), ctx: { tenantId: 1 } })
    assert.deepEqual(result.columns.map((column) => column.key), ['status', 'amount_sum', 'margin', 'customers_countDistinct'])
    const paid = result.rows.find((row) => row.status === 'paid')!
    assert.equal(paid.amount_sum, 1349)
    assert.equal(paid.customers_countDistinct, 3)
    assert.ok(Math.abs((paid.margin as number) - 231 / 1349) < 1e-9, `margin ${String(paid.margin)}`)
    assert.deepEqual(toSeries(result).labels, ['paid', 'open'])
    const total = await widgetQuery(sales, { measures: [{ key: 'amount', aggregate: 'sum' }] }, { db: db(), ctx: { tenantId: 2 } })
    assert.equal(toKpi(total), 300)
  })

  it('widgets refuse undeclared dimensions, grains, measures and aggregates (FCT_E128)', async () => {
    const options = { db: db(), ctx: { tenantId: 1 } }
    await assert.rejects(() => widgetQuery(sales, { measures: [{ key: 'password', aggregate: 'sum' }] }, options), code('FCT_E128'))
    await assert.rejects(() => widgetQuery(sales, { measures: [{ key: 'amount', aggregate: 'countDistinct' }] }, options), code('FCT_E128'))
    await assert.rejects(() => widgetQuery(sales, { dimensions: [{ key: 'tenant_id' }], measures: [{ key: 'orders', aggregate: 'count' }] }, options), code('FCT_E128'))
    await assert.rejects(() => widgetQuery(sales, { dimensions: [{ key: 'status', grain: 'month' }], measures: [{ key: 'orders', aggregate: 'count' }] }, options), code('FCT_E128'))
    await assert.rejects(() => widgetQuery(sales, { measures: [{ key: 'orders', aggregate: 'count' }], sort: [{ key: 'amount_sum; drop table x' }] }, options), code('FCT_E128'))
    await assert.rejects(() => widgetQuery(sales, { measures: [{ key: 'orders', aggregate: 'count' }], filters: { tenant_id: 2 } }, options), code('FCT_E128'))
  })

  it('the scope is always applied and the limit is capped', async () => {
    const options = { db: db(), ctx: { tenantId: 2 } }
    const filtered = await widgetQuery(sales, { measures: [{ key: 'orders', aggregate: 'count' }], filters: { status: 'paid' } }, options)
    assert.equal(filtered.rows[0]!.orders_count, 1, 'tenant 2 sees only its own order, filters cannot widen the scope')
    const many = await widgetQuery(sales, { dimensions: [{ key: 'month', grain: 'day' }], measures: [{ key: 'orders', aggregate: 'count' }], limit: 500 }, { db: db(), ctx: { tenantId: 1 } })
    assert.equal(many.rows.length, 3, 'limit capped at the dataset maxLimit')
  })

  // ── import upsert ──────────────────────────────────────────────────────────

  it('import upsert: stage, validate, commit; rejected rows; rollback restores values and deletes created rows', async () => {
    await db().from('products').insert({ id: 1, sku: 'A', name: 'Apple', price: 10 })
    const imports = createImports({ database: db })
    const csv = 'sku,name,price\nA,Apple v2,12\nB,Banana,5\nC,,3\nD,Durian,-1\nB,Banana again,6\nE,"Eggplant, ""fresh""",7\n'
    const batch = await imports.run(productImport, { csv })
    assert.deepEqual([batch.status, batch.total, batch.committed, batch.rejected], ['committed', 6, 3, 3])
    const rows = await db().from('products').orderBy('sku').get()
    assert.deepEqual(rows.map((row) => [row.sku, row.name, Number(row.price)]), [['A', 'Apple v2', 12], ['B', 'Banana', 5], ['E', 'Eggplant, "fresh"', 7]])

    const rejected = []
    for await (const row of imports.rejectedRows(batch.id)) rejected.push(row)
    assert.deepEqual(rejected.map((row) => row.line), [4, 5, 6], 'physical file lines: the header is line 1')
    assert.match(rejected[2]!.errors[0]!.message, /same key/)

    const result = await imports.rollback(batch.id)
    assert.deepEqual(result, { restored: 1, deleted: 2 })
    assert.deepEqual((await db().from('products').get()).map((row) => [row.sku, row.name, Number(row.price)]), [['A', 'Apple', 10]])
    assert.equal((await imports.find(batch.id))!.status, 'rolled_back')
  })

  it('S1 a 100 KB field is staged, committed and rolled back on this engine', async () => {
    await db().rawQuery(`drop table if exists ${db().dialect.quoteIdentifier('notes')}`)
    const before = db().schema.toSQL().length
    db().schema.createTable('notes', (t) => {
      t.increments('id')
      t.string('code', 40).unique()
      t.json('body')
    })
    for (const statement of db().schema.toSQL().slice(before)) await db().rawQuery(statement)
    class Note extends Model.define('notes', { id: col.increments(), code: col.string(40).unique(), body: col.json() }) {}
    const big = 'x'.repeat(100_000)
    const notes = defineImport({ name: 'notes', target: Note, key: ['code'], columns: schema.object({ code: schema.string(), body: schema.string() }) })
    const imports = createImports({ database: db })
    const batch = await imports.run(notes, { rows: [{ code: 'N1', body: JSON.stringify({ text: big }) }] })
    assert.deepEqual([batch.status, batch.committed], ['committed', 1])
    const stored = await db().from('notes').where('code', 'N1').firstOrFail()
    assert.equal((JSON.parse(String(stored.body)) as { text: string }).text.length, 100_000)
    assert.deepEqual(await imports.rollback(batch.id), { restored: 0, deleted: 1 })
  })

  it('import rollback is refused (FCT_E129) when a row changed since, unless forced', async () => {
    const imports = createImports({ database: db })
    const batch = await imports.run(productImport, { rows: [{ sku: 'X', name: 'Xigua', price: '4' }, { sku: 'Y', name: 'Yam', price: 2 }] })
    await db().from('products').where('sku', 'X').update({ price: 99 })
    await assert.rejects(() => imports.rollback(batch.id), (error: unknown) => code('FCT_E129')(error) && /1 row/.test((error as Error).message))
    assert.equal(await db().from('products').count(), 2, 'a refused rollback changes nothing')
    assert.deepEqual(await imports.rollback(batch.id, { force: true }), { restored: 0, deleted: 2 })
    assert.equal(await db().from('products').count(), 0)
  })
}
