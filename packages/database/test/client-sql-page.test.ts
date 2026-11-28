import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { compareRanges, copyRange, createDialect, deleteCopied, missingKeys, mysqlDialect, pageClientSql, postgresDialect, sqliteDialect } from '../src/index.ts'
import type { Database, DbValue, Dialect, Row } from '../src/index.ts'
import { tempSqliteDatabase } from '../src/conformance/temp-sqlite.ts'

async function seeded() {
  const temp = await tempSqliteDatabase({ prefix: 'factoria-page-' })
  await temp.db.rawQuery('create table people (id integer primary key, name text, city text, active integer)')
  await temp.db.rawQuery(
    "insert into people (id, name, city, active) values (1, 'Ana', 'Jakarta', 1), (2, '50% Off', 'Bandung', 0), (3, 'Budi_X', 'Jakarta', 1), (4, 'O''Neil', 'Surabaya', 1), (5, 'Cici', 'Jakarta', 0)",
  )
  return temp
}

async function captureColumnSearchSql(dialect: Dialect): Promise<string> {
  const queries: string[] = []
  const fakeDb: Database = {
    name: dialect.name,
    dialect,
    from: () => { throw new Error('unused') },
    rawQuery: () => { throw new Error('unused') },
    transaction: () => { throw new Error('unused') },
    connection: () => { throw new Error('unused') },
    schema: {} as Database['schema'],
    stream: () => ({ async *[Symbol.asyncIterator]() {} }),
    async query<R extends Row = Row>(sql: string) {
      queries.push(sql)
      return { rows: [{ aggregate: 0 }] as unknown as R[], rowCount: 0, insertId: undefined }
    },
  }
  await pageClientSql(fakeDb, 'select id, name from people', { columnSearch: { name: 'a' }, offset: 0, limit: 10 })
  return queries[2]!
}

const SQL = 'select id, name, city, active from people'

describe('pageClientSql', () => {
  it('reports total, filtered and the page rows', async () => {
    await using temp = await seeded()
    const page = await pageClientSql(temp.db, SQL, { offset: 0, limit: 2, order: [{ column: 'id', dir: 'asc' }] })
    assert.equal(page.total, 5)
    assert.equal(page.filtered, 5)
    assert.deepEqual(
      page.rows.map((row) => row.id),
      [1, 2],
    )
    const second = await pageClientSql(temp.db, SQL, { offset: 2, limit: 2, order: [{ column: 'id', dir: 'asc' }] })
    assert.deepEqual(
      second.rows.map((row) => row.id),
      [3, 4],
    )
  })

  it('searches with literal % and _ and an explicit escape', async () => {
    await using temp = await seeded()
    const percent = await pageClientSql(temp.db, SQL, { search: { value: '50%', columns: ['name'] }, offset: 0, limit: 10 })
    assert.equal(percent.filtered, 1)
    assert.equal(percent.rows[0]?.name, '50% Off')
    const underscore = await pageClientSql(temp.db, SQL, { search: { value: '_', columns: ['name'] }, offset: 0, limit: 10 })
    assert.equal(underscore.filtered, 1)
    assert.equal(underscore.rows[0]?.name, 'Budi_X')
    assert.equal(percent.total, 5)
  })

  it('ORs the search across its columns and ANDs the filters', async () => {
    await using temp = await seeded()
    const page = await pageClientSql(temp.db, SQL, {
      search: { value: 'jakarta', columns: ['name', 'city'] },
      filters: { active: 1 },
      offset: 0,
      limit: 10,
      order: [{ column: 'id', dir: 'desc' }],
    })
    assert.equal(page.filtered, 2)
    assert.deepEqual(
      page.rows.map((row) => row.id),
      [3, 1],
    )
  })

  it('filters null with is null and binds quoted values safely', async () => {
    await using temp = await seeded()
    const nullFilter = await pageClientSql(temp.db, 'select id, name, city, active from people where 1 = 1', { filters: { city: null }, offset: 0, limit: 10 })
    assert.equal(nullFilter.filtered, 0)
    const quoted = await pageClientSql(temp.db, SQL, { filters: { name: "O'Neil" }, offset: 0, limit: 10 })
    assert.equal(quoted.filtered, 1)
    const injected = await pageClientSql(temp.db, SQL, { filters: { name: "x' or '1'='1" }, offset: 0, limit: 10 })
    assert.equal(injected.filtered, 0)
  })

  it('refuses a column name that is not a plain identifier, with FCT_E141', async () => {
    await using temp = await seeded()
    await assert.rejects(
      pageClientSql(temp.db, SQL, { filters: { 'name; drop table people --': 'x' }, offset: 0, limit: 10 }),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E141',
    )
    await assert.rejects(
      pageClientSql(temp.db, SQL, { order: [{ column: 'id) or 1=1 --', dir: 'asc' }], offset: 0, limit: 10 }),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E141',
    )
    const still = await temp.db.rawQuery('select count(*) as n from people')
    assert.equal(Number(still.rows[0]?.n), 5)
  })

  it('refuses a statement that already has a trailing LIMIT', async () => {
    await using temp = await seeded()
    await assert.rejects(
      pageClientSql(temp.db, 'select id from people limit 3', { offset: 0, limit: 2 }),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E141' && error.message.includes('remove LIMIT; paging adds its own'),
    )
  })

  it('refuses paging values outside the allowed range', async () => {
    await using temp = await seeded()
    for (const options of [
      { offset: -1, limit: 10 },
      { offset: 0, limit: 0 },
      { offset: 0, limit: 10_001 },
      { offset: 0.5, limit: 10 },
    ]) {
      await assert.rejects(pageClientSql(temp.db, SQL, options), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E141')
    }
  })

  it('uses one count query and pages the statement directly when there are no conditions and no outer order', async () => {
    await using temp = await seeded()
    const queries: { sql: string; bindings: readonly DbValue[] }[] = []
    const recording: Database = {
      ...temp.db,
      dialect: temp.db.dialect,
      async query<R extends Row = Row>(sql: string, bindings: readonly DbValue[] = [], options?: { readonly signal?: AbortSignal }) {
        queries.push({ sql, bindings })
        return temp.db.query<R>(sql, bindings, options)
      },
    }
    const orderedSql = 'select id, name, city, active from people order by id desc -- keep comment'
    const page = await pageClientSql(recording, orderedSql, { offset: 1, limit: 2 })
    assert.equal(page.total, 5)
    assert.equal(page.filtered, 5)
    assert.deepEqual(page.rows.map((row) => row.id), [4, 3])
    assert.equal(queries.length, 2, 'one count query plus one direct page query')
    assert.match(queries[0]!.sql, /^select count\(\*\) as aggregate from \(/)
    assert.equal(queries[1]!.sql, `${orderedSql}\nlimit ? offset ?`)
    assert.deepEqual(queries[1]!.bindings, [2, 1])
  })

  it('reuses total as filtered when there are no conditions even with an outer order', async () => {
    await using temp = await seeded()
    const queries: string[] = []
    const recording: Database = {
      ...temp.db,
      dialect: temp.db.dialect,
      async query<R extends Row = Row>(sql: string, bindings: readonly DbValue[] = [], options?: { readonly signal?: AbortSignal }) {
        queries.push(sql)
        return temp.db.query<R>(sql, bindings, options)
      },
    }
    const page = await pageClientSql(recording, SQL, { offset: 0, limit: 2, order: [{ column: 'id', dir: 'desc' }] })
    assert.equal(page.total, 5)
    assert.equal(page.filtered, 5)
    assert.deepEqual(page.rows.map((row) => row.id), [5, 4])
    assert.equal(queries.length, 2, 'only one count query runs')
  })

  it('passes newline-separated sql and accurate hasOrderBy to dialect.paginate when paging directly', async () => {
    const paginateCalls: { sql: string; hasOrderBy: boolean }[] = []
    const customDialect: Dialect = Object.freeze({
      ...createDialect({
        name: 'mssql',
        quote: '"',
        placeholder: (index) => `@p${index + 1}`,
        supportsReturning: false,
        transactionalDdl: true,
        columnType: () => 'nvarchar(max)',
        toDriver: (value) => value,
      }),
      paginate: ((sql, limit, offset, bind, hasOrderBy) => {
        paginateCalls.push({ sql, hasOrderBy })
        const order = hasOrderBy ? '' : ' order by (select null)'
        return `${sql}${order} offset ${bind(offset ?? 0)} rows fetch next ${bind(limit ?? 10)} rows only`
      }) satisfies Dialect['paginate'],
    })
    const seen: string[] = []
    const fakeDb: Database = {
      name: 'fake',
      dialect: customDialect,
      from: () => { throw new Error('unused') },
      rawQuery: () => { throw new Error('unused') },
      transaction: () => { throw new Error('unused') },
      connection: () => { throw new Error('unused') },
      schema: {} as Database['schema'],
      stream: () => ({ async *[Symbol.asyncIterator]() {} }),
      async query<R extends Row = Row>(sql: string) {
        seen.push(sql)
        return { rows: [{ aggregate: 2 }] as unknown as R[], rowCount: 0, insertId: undefined }
      },
    }
    await pageClientSql(fakeDb, 'select id from people order by id -- note', { offset: 0, limit: 5 })
    await pageClientSql(fakeDb, 'select id from (select id from people order by id) sub', { offset: 0, limit: 5 })
    assert.deepEqual(paginateCalls, [
      { sql: 'select id from people order by id -- note\n', hasOrderBy: true },
      { sql: 'select id from (select id from people order by id) sub\n', hasOrderBy: false },
    ])
    assert.ok(seen[1]!.includes('-- note\n offset @p1'))
  })

  it('supports per-column case-insensitive columnSearch with escaping and ignores empty values', async () => {
    await using temp = await seeded()
    const page = await pageClientSql(temp.db, SQL, {
      columnSearch: { name: 'ANA', city: 'JAK' },
      offset: 0,
      limit: 10,
    })
    assert.equal(page.total, 5)
    assert.equal(page.filtered, 1)
    assert.equal(page.rows[0]?.id, 1)

    const pct = await pageClientSql(temp.db, SQL, {
      columnSearch: { name: '50%', city: '' },
      offset: 0,
      limit: 10,
    })
    assert.equal(pct.filtered, 1)
    assert.equal(pct.rows[0]?.name, '50% Off')

    const numericCol = await pageClientSql(temp.db, SQL, {
      columnSearch: { id: '3' },
      offset: 0,
      limit: 10,
    })
    assert.equal(numericCol.filtered, 1)
    assert.equal(numericCol.rows[0]?.name, 'Budi_X')

    // Only empty columnSearch values leaves no conditions -> reuses total and skips second count.
    const emptyOnly = await pageClientSql(temp.db, SQL, {
      columnSearch: { name: '' },
      offset: 0,
      limit: 2,
    })
    assert.equal(emptyOnly.total, 5)
    assert.equal(emptyOnly.filtered, 5)
  })

  it('builds dialect-appropriate text casts for columnSearch', async () => {
    const oracleDialect = createDialect({ name: 'oracle', quote: '"', placeholder: (i) => `:${i + 1}`, supportsReturning: false, transactionalDdl: false, columnType: () => 'clob', toDriver: (v) => v })
    const mssqlDialect = createDialect({ name: 'mssql', quote: '"', placeholder: (i) => `@p${i + 1}`, supportsReturning: false, transactionalDdl: true, columnType: () => 'nvarchar(max)', toDriver: (v) => v })
    assert.ok((await captureColumnSearchSql(mysqlDialect)).includes("lower(cast(`name` as char)) like lower(?) escape '!'"))
    assert.ok((await captureColumnSearchSql(postgresDialect)).includes("lower(cast(\"name\" as text)) like lower($1) escape '!'"))
    assert.ok((await captureColumnSearchSql(sqliteDialect)).includes("lower(cast(\"name\" as text)) like lower(?) escape '!'"))
    assert.ok((await captureColumnSearchSql(mssqlDialect)).includes("lower(cast(\"name\" as nvarchar(max))) like lower(@p1) escape '!'"))
    assert.ok((await captureColumnSearchSql(oracleDialect)).includes("lower(to_char(\"name\")) like lower(:1) escape '!'"))
  })

  it('accepts table.column in search, columnSearch, filters and order and rejects malformed dotted names', async () => {
    await using temp = await seeded()
    const page = await pageClientSql(temp.db, SQL, {
      search: { value: 'Jakarta', columns: ['people.city'] },
      columnSearch: { 'people.name': 'budi' },
      filters: { 'people.active': 1 },
      order: [{ column: 'people.id', dir: 'asc' }],
      offset: 0,
      limit: 10,
    })
    assert.equal(page.filtered, 1)
    assert.equal(page.rows[0]?.id, 3)

    for (const bad of ['a.b.name', '.name', 'people.', 'bad;sql.name', 'people.bad;sql']) {
      await assert.rejects(
        pageClientSql(temp.db, SQL, { columnSearch: { [bad]: 'x' }, offset: 0, limit: 10 }),
        (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E141',
        bad,
      )
      await assert.rejects(
        pageClientSql(temp.db, SQL, { filters: { [bad]: 'x' }, offset: 0, limit: 10 }),
        (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E141',
        bad,
      )
    }
  })
})

describe('copyRange', () => {
  it('copies a key range in order and reports matched', async () => {
    await using source = await seeded()
    await using target = await tempSqliteDatabase({ prefix: 'factoria-copy-target-' })
    await target.db.rawQuery('create table people (id integer primary key, name text, city text, active integer)')
    const result = await copyRange({ source: source.db, target: target.db, table: 'people', key: 'id', from: 2, to: 4, batchSize: 2, dryRun: false })
    assert.equal(result.planned, 3)
    assert.equal(result.copied, 3)
    assert.equal(result.matched, true)
    assert.equal(result.target.count, 3)
    assert.equal(Number(result.target.min), 2)
    assert.equal(Number(result.target.max), 4)
  })

  it('is idempotent when run again', async () => {
    await using source = await seeded()
    await using target = await tempSqliteDatabase({ prefix: 'factoria-copy-again-' })
    await target.db.rawQuery('create table people (id integer primary key, name text, city text, active integer)')
    await copyRange({ source: source.db, target: target.db, table: 'people', key: 'id', from: 1, to: 5, dryRun: false })
    const again = await copyRange({ source: source.db, target: target.db, table: 'people', key: 'id', from: 1, to: 5, dryRun: false })
    assert.equal(again.matched, true)
    assert.equal(again.target.count, 5)
  })

  it('writes nothing with dryRun, which is the default', async () => {
    await using source = await seeded()
    await using target = await tempSqliteDatabase({ prefix: 'factoria-copy-dry-' })
    await target.db.rawQuery('create table people (id integer primary key, name text, city text, active integer)')
    const result = await copyRange({ source: source.db, target: target.db, table: 'people', key: 'id', from: 1, to: 5 })
    assert.equal(result.planned, 5)
    assert.equal(result.copied, 0)
    assert.equal(result.target.count, 0)
    assert.equal(result.matched, false)
  })

  it('reports matched false when the target has an extra row in range', async () => {
    await using source = await seeded()
    await using target = await tempSqliteDatabase({ prefix: 'factoria-copy-extra-' })
    await target.db.rawQuery('create table people (id integer primary key, name text, city text, active integer)')
    await copyRange({ source: source.db, target: target.db, table: 'people', key: 'id', from: 1, to: 5, dryRun: false })
    await source.db.rawQuery('delete from people where id = 2', [])
    const check = await copyRange({ source: source.db, target: target.db, table: 'people', key: 'id', from: 1, to: 5 })
    assert.equal(check.matched, false)
    assert.equal(check.source.count, 4)
    assert.equal(check.target.count, 5)
  })

  it('refuses unsafe table or key names', async () => {
    await using source = await seeded()
    await using target = await tempSqliteDatabase({ prefix: 'factoria-copy-bad-' })
    await assert.rejects(
      copyRange({ source: source.db, target: target.db, table: 'people; drop table people', key: 'id', from: 1, to: 2 }),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E141',
    )
  })

  it('supports targetTable, columns mapping, mapRow, defaults, where and composite uniqueBy', async () => {
    await using source = await tempSqliteDatabase({ prefix: 'factoria-copy-ext-src-' })
    await using target = await tempSqliteDatabase({ prefix: 'factoria-copy-ext-dst-' })
    await source.db.rawQuery('create table src_items (id integer primary key, tenant_id integer not null, ext_id text not null, title text, active integer)')
    await source.db.rawQuery(
      "insert into src_items values (1, 10, 'a', 'alpha', 1), (2, 10, 'b', 'beta', 0), (3, 10, 'c', 'gamma', 1), (4, 20, 'a', 'delta', 1)",
    )
    await target.db.rawQuery('create table dst_items (tenant_id integer not null, ext_id text not null, label text, synced_from text, primary key (tenant_id, ext_id))')

    const result = await copyRange({
      source: source.db,
      target: target.db,
      table: 'src_items',
      targetTable: 'dst_items',
      key: 'id',
      from: 1,
      to: 4,
      where: { active: 1 },
      columns: { tenant_id: 'tenant_id', ext_id: 'ext_id', label: 'title' },
      mapRow: (row) => ({ ...row, label: String(row.label).toUpperCase() }),
      defaults: { synced_from: 'legacy', label: 'fallback' },
      uniqueBy: ['tenant_id', 'ext_id'],
      batchSize: 2,
      dryRun: false,
    })
    assert.equal(result.planned, 3)
    assert.equal(result.copied, 3)
    const rows = (await target.db.rawQuery('select tenant_id, ext_id, label, synced_from from dst_items order by tenant_id, ext_id')).rows
    assert.deepEqual(
      rows.map((row) => ({ ...row })),
      [
        { tenant_id: 10, ext_id: 'a', label: 'ALPHA', synced_from: 'legacy' },
        { tenant_id: 10, ext_id: 'c', label: 'GAMMA', synced_from: 'legacy' },
        { tenant_id: 20, ext_id: 'a', label: 'DELTA', synced_from: 'legacy' },
      ],
    )
  })
})

describe('compareRanges, missingKeys and deleteCopied', () => {
  it('compareRanges reports source, target and matched with optional targetTable and where', async () => {
    await using source = await seeded()
    await using target = await tempSqliteDatabase({ prefix: 'factoria-cmp-target-' })
    await target.db.rawQuery('create table archive_people (id integer primary key, name text, city text, active integer)')
    await copyRange({
      source: source.db,
      target: target.db,
      table: 'people',
      targetTable: 'archive_people',
      key: 'id',
      from: 1,
      to: 5,
      where: { active: 1 },
      dryRun: false,
    })
    const matched = await compareRanges({
      source: source.db,
      target: target.db,
      sourceTable: 'people',
      targetTable: 'archive_people',
      key: 'id',
      from: 1,
      to: 5,
      where: { active: 1 },
    })
    assert.equal(matched.matched, true)
    assert.equal(matched.source.count, 3)
    assert.equal(matched.target.count, 3)
    assert.equal(Number(matched.target.min), 1)
    assert.equal(Number(matched.target.max), 4)
  })

  it('missingKeys returns distinct source values absent in target with batched IN lookups, where and limit', async () => {
    await using source = await tempSqliteDatabase({ prefix: 'factoria-miss-src-' })
    await using target = await tempSqliteDatabase({ prefix: 'factoria-miss-dst-' })
    await source.db.rawQuery('create table events (id integer primary key, user_key text, active integer)')
    await source.db.rawQuery(
      "insert into events values (1, 'u1', 1), (2, 'u2', 1), (3, 'u2', 1), (4, 'u3', 1), (5, 'u4', 0), (6, 'u5', 1), (7, 'u6', 1)",
    )
    await target.db.rawQuery('create table users (code text primary key)')
    await target.db.rawQuery("insert into users values ('u1'), ('u5')")

    const allMissing = await missingKeys({
      source: source.db,
      target: target.db,
      sourceTable: 'events',
      targetTable: 'users',
      column: 'user_key',
      targetColumn: 'code',
      where: { active: 1 },
      batchSize: 2,
    })
    assert.deepEqual(allMissing, ['u2', 'u3', 'u6'])

    const limited = await missingKeys({
      source: source.db,
      target: target.db,
      sourceTable: 'events',
      targetTable: 'users',
      column: 'user_key',
      targetColumn: 'code',
      where: { active: 1 },
      batchSize: 2,
      limit: 2,
    })
    assert.deepEqual(limited, ['u2', 'u3'])
  })

  it('deleteCopied deletes only confirmed target keys in batches and defaults to dryRun', async () => {
    await using source = await seeded()
    await using target = await tempSqliteDatabase({ prefix: 'factoria-del-target-' })
    await target.db.rawQuery('create table archive_people (id integer primary key, name text, city text, active integer)')
    await copyRange({
      source: source.db,
      target: target.db,
      table: 'people',
      targetTable: 'archive_people',
      key: 'id',
      from: 1,
      to: 5,
      where: { active: 1 },
      dryRun: false,
    })

    const dry = await deleteCopied({
      source: source.db,
      target: target.db,
      table: 'people',
      targetTable: 'archive_people',
      key: 'id',
      from: 1,
      to: 5,
      batchSize: 2,
    })
    assert.deepEqual(dry, { checked: 5, deleted: 0, kept: 5 })
    assert.equal(await source.db.from('people').count(), 5)

    const real = await deleteCopied({
      source: source.db,
      target: target.db,
      table: 'people',
      targetTable: 'archive_people',
      key: 'id',
      from: 1,
      to: 5,
      batchSize: 2,
      dryRun: false,
    })
    assert.deepEqual(real, { checked: 5, deleted: 3, kept: 2 })
    const remainingIds = (await source.db.from('people').select('id').orderBy('id').get()).map((row) => row.id)
    assert.deepEqual(remainingIds, [2, 5])
  })
})
