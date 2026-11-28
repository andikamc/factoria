import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { defineFileRegistry, fileRegistryChecksumIndexMigration, fileRegistryMigration } from '../src/registry.ts'

let db: DatabaseManager

before(async () => {
  db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  // The schema builder plans statements; `up` itself runs nothing, so the test runs what it planned.
  for (const statement of collectStatements(db, () => fileRegistryMigration().up({ schema: db.schema } as never))) {
    await db.rawQuery(statement)
  }
})

after(async () => {
  await db.close()
})

/** Statements a migration step plans on the schema builder, without running them. */
function collectStatements(manager: DatabaseManager, step: () => void): string[] {
  const planned = manager.schema.toSQL().length
  step()
  return manager.schema.toSQL().slice(planned)
}

describe('fileRegistryMigration', () => {
  it('creates the files table with its unique (disk, path) index', async () => {
    const columns = (await db.schema.columns('files')).map((column) => column.name)
    assert.deepEqual(columns, ['id', 'disk', 'path', 'owner', 'kind', 'mime', 'size', 'checksum', 'meta', 'created_at'])
    assert.equal(await db.schema.hasTable('files'), true)
  })

  it('drops the table on down', async () => {
    const other = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    try {
      const migration = fileRegistryMigration('files_down')
      for (const statement of collectStatements(other, () => migration.up({ schema: other.schema } as never))) await other.rawQuery(statement)
      assert.equal(await other.schema.hasTable('files_down'), true)
      for (const statement of collectStatements(other, () => migration.down({ schema: other.schema } as never))) await other.rawQuery(statement)
      assert.equal(await other.schema.hasTable('files_down'), false)
    } finally {
      await other.close()
    }
  })
})

describe('defineFileRegistry', () => {
  const registry = defineFileRegistry({ database: () => db })

  it('records a row with a new id and finds it by id and by path', async () => {
    const record = await registry.record({ disk: 'uploads', path: 'a/one.png', size: 12, mimeType: 'image/png', owner: 'u1', kind: 'avatar', meta: { w: 4 } })
    assert.match(record.id, /^[0-9a-f-]{36}$/)
    assert.equal(record.meta?.w, 4)

    const byId = await registry.find(record.id)
    assert.equal(byId?.path, 'a/one.png')
    assert.equal(byId?.mime, 'image/png')
    assert.equal(byId?.size, 12)
    assert.deepEqual(byId?.meta, { w: 4 })
    assert.equal(byId?.checksum, null)

    const byPath = await registry.findByPath('uploads', 'a/one.png')
    assert.equal(byPath?.id, record.id)
    assert.equal(await registry.findByPath('other-disk', 'a/one.png'), undefined)
  })

  it('findOwned returns undefined for another owner', async () => {
    const record = await registry.record({ disk: 'uploads', path: 'owned/x.txt', size: 1, owner: 'alice' })
    assert.equal((await registry.findOwned(record.id, 'alice'))?.id, record.id)
    assert.equal(await registry.findOwned(record.id, 'bob'), undefined)
  })

  it('rejects a second row with the same (disk, path) through the database error', async () => {
    await registry.record({ disk: 'dup', path: 'same.bin', size: 1 })
    await assert.rejects(registry.record({ disk: 'dup', path: 'same.bin', size: 2 }), (error: Error) => {
      assert.doesNotMatch(error.message, /^FCT_/)
      return true
    })
  })

  it('deletes a row and reports whether one was removed', async () => {
    const record = await registry.record({ disk: 'uploads', path: 'gone.txt', size: 3 })
    assert.equal(await registry.delete(record.id), true)
    assert.equal(await registry.find(record.id), undefined)
    assert.equal(await registry.delete(record.id), false)
  })

  it('pages newest first with a cursor and no duplicates or skips', async () => {
    const pager = defineFileRegistry({ database: () => db, table: 'files' })
    for (let index = 0; index < 5; index += 1) {
      await pager.record({ disk: 'pages', path: `p/${index}.txt`, size: index, owner: 'pager' })
    }
    const first = await pager.list('pager', { limit: 2 })
    assert.equal(first.length, 2)
    const last = first[1]!
    const second = await pager.list('pager', { limit: 2, before: { createdAt: last.createdAt, id: last.id } })
    assert.equal(second.length, 2)

    const seen = [...first, ...second]
    assert.equal(new Set(seen.map((row) => row.id)).size, 4)
    for (let index = 1; index < seen.length; index += 1) {
      const previous = seen[index - 1]!
      const current = seen[index]!
      assert.ok(Temporal.Instant.compare(previous.createdAt, current.createdAt) >= 0)
    }
  })

  it('rejects a limit outside 1 to 500', async () => {
    await assert.rejects(registry.list('pager', { limit: 0 }), RangeError)
    await assert.rejects(registry.list('pager', { limit: 501 }), RangeError)
  })

  it('accepts caller-supplied id and createdAt, and validates id length and emptiness', async () => {
    const t = Temporal.Instant.from('2026-01-15T12:00:00Z')
    const maxId = 'f'.repeat(64)
    const custom = await registry.record({ id: maxId, createdAt: t, disk: 'uploads', path: 'custom/id.txt', size: 7 })
    assert.equal(custom.id, maxId)
    assert.equal(custom.createdAt.epochNanoseconds, t.epochNanoseconds)
    const fetched = await registry.find(maxId)
    assert.equal(fetched?.id, maxId)
    assert.equal(fetched?.createdAt.epochNanoseconds, t.epochNanoseconds)

    await assert.rejects(registry.record({ id: '', disk: 'uploads', path: 'bad1.txt', size: 1 }), RangeError)
    await assert.rejects(registry.record({ id: '   ', disk: 'uploads', path: 'bad2.txt', size: 1 }), RangeError)
    await assert.rejects(registry.record({ id: 'x'.repeat(65), disk: 'uploads', path: 'bad3.txt', size: 1 }), RangeError)
  })

  it('findDuplicates groups records by shared checksum (oldest first) with filters and limit', async () => {
    const t1 = Temporal.Instant.from('2026-02-01T10:00:00Z')
    const t2 = Temporal.Instant.from('2026-02-02T10:00:00Z')
    const t3 = Temporal.Instant.from('2026-02-03T10:00:00Z')

    await registry.record({ id: 'dup-a2', disk: 'd', path: 'a2.png', size: 10, owner: 'u-dup', kind: 'avatar', checksum: 'sum-aaa', createdAt: t2 })
    await registry.record({ id: 'dup-a1', disk: 'd', path: 'a1.png', size: 10, owner: 'u-dup', kind: 'avatar', checksum: 'sum-aaa', createdAt: t1 })
    await registry.record({ id: 'dup-a3', disk: 'd', path: 'a3.png', size: 10, owner: 'u-dup', kind: 'doc', checksum: 'sum-aaa', createdAt: t3 })
    await registry.record({ id: 'dup-b1', disk: 'd', path: 'b1.png', size: 10, owner: 'u-dup', kind: 'avatar', checksum: 'sum-bbb', createdAt: t1 })
    await registry.record({ id: 'dup-b2', disk: 'd', path: 'b2.png', size: 10, owner: 'other-owner', kind: 'avatar', checksum: 'sum-bbb', createdAt: t2 })
    await registry.record({ id: 'dup-unique', disk: 'd', path: 'u.png', size: 10, owner: 'u-dup', kind: 'avatar', checksum: 'sum-uniq', createdAt: t1 })
    await registry.record({ id: 'dup-null1', disk: 'd', path: 'n1.png', size: 10, owner: 'u-dup', kind: 'avatar', createdAt: t1 })
    await registry.record({ id: 'dup-null2', disk: 'd', path: 'n2.png', size: 10, owner: 'u-dup', kind: 'avatar', createdAt: t2 })

    const allForOwner = await registry.findDuplicates({ owner: 'u-dup' })
    assert.equal(allForOwner.length, 1)
    assert.deepEqual(
      allForOwner[0]!.map((r) => r.id),
      ['dup-a1', 'dup-a2', 'dup-a3'],
      'oldest first within group',
    )

    const byKind = await registry.findDuplicates({ owner: 'u-dup', kind: 'avatar' })
    assert.deepEqual(
      byKind[0]!.map((r) => r.id),
      ['dup-a1', 'dup-a2'],
    )

    const bounded = await registry.findDuplicates({ owner: 'u-dup', since: t2, until: t3 })
    assert.deepEqual(
      bounded[0]!.map((r) => r.id),
      ['dup-a2', 'dup-a3'],
    )

    const acrossOwners = await registry.findDuplicates({ kind: 'avatar', limit: 1 })
    assert.equal(acrossOwners.length, 1)
    assert.equal(acrossOwners[0]![0]!.checksum, 'sum-aaa')

    const bothGroups = await registry.findDuplicates({ kind: 'avatar' })
    assert.equal(bothGroups.length, 2)
    assert.deepEqual(
      bothGroups.map((g) => g.map((r) => r.id)),
      [['dup-a1', 'dup-a2'], ['dup-b1', 'dup-b2']],
    )
  })
})

describe('fileRegistryChecksumIndexMigration', () => {
  it('creates and drops a non-unique index on checksum', async () => {
    const other = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    try {
      const base = fileRegistryMigration('files_idx')
      const idx = fileRegistryChecksumIndexMigration('files_idx')
      for (const s of collectStatements(other, () => base.up({ schema: other.schema } as never))) await other.rawQuery(s)
      const upSql = collectStatements(other, () => idx.up({ schema: other.schema } as never))
      assert.match(upSql[0] ?? '', /create index/i)
      assert.doesNotMatch(upSql[0] ?? '', /unique/i)
      for (const s of upSql) await other.rawQuery(s)

      const reg = defineFileRegistry({ database: () => other, table: 'files_idx' })
      await reg.record({ disk: 'd', path: '1.bin', size: 1, checksum: 'same' })
      await reg.record({ disk: 'd', path: '2.bin', size: 1, checksum: 'same' })
      assert.equal((await reg.findDuplicates()).length, 1)

      const downSql = collectStatements(other, () => idx.down({ schema: other.schema } as never))
      for (const s of downSql) await other.rawQuery(s)
    } finally {
      await other.close()
    }
  })
})
