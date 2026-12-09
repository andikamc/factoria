import assert from 'node:assert/strict'
import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createDatabaseManager, createMigrator, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { activityLogHashChainMigration, activityLogMigration, createActivityLog, verifyActivityChain } from '../src/index.ts'

async function withChain(run: (manager: DatabaseManager) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-chain-'))
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, 'c.sqlite') }) } }))
  try {
    await createMigrator({
      database: manager,
      migrations: { '0001_activity': activityLogMigration(), '0002_chain': activityLogHashChainMigration() },
    }).migrate()
    await run(manager)
  } finally {
    await manager.close()
    await rm(dir, { recursive: true, force: true })
  }
}

async function appendMany(manager: DatabaseManager, key: { hashChain: true | { key: string } }, count: number): Promise<void> {
  const log = createActivityLog(() => manager, key)
  for (let index = 0; index < count; index += 1) await log.on({ type: 'invoice', id: index }).log(`entry ${index}`)
}

describe('hash chain', () => {
  it('links each entry to the previous hash and verifies end to end', async () => {
    await withChain(async (manager) => {
      await appendMany(manager, { hashChain: true }, 3)
      const rows = await manager.from('activity_log').orderBy('id', 'asc').get()
      assert.equal(rows[0]?.prev_hash, null)
      assert.equal(rows[1]?.prev_hash, rows[0]?.hash)
      assert.equal(rows[2]?.prev_hash, rows[1]?.hash)
      assert.deepEqual(await verifyActivityChain({ database: () => manager }), { ok: true, checked: 3 })
    })
  })

  it('detects an edited row and names it', async () => {
    await withChain(async (manager) => {
      await appendMany(manager, { hashChain: true }, 3)
      await manager.from('activity_log').where('id', 2).update({ description: 'tampered' })
      const report = await verifyActivityChain({ database: () => manager })
      assert.equal(report.ok, false)
      assert.deepEqual(report.firstBad, { id: 2, reason: 'hash' })
    })
  })

  it('detects a deleted row as a broken link at the row after it', async () => {
    await withChain(async (manager) => {
      await appendMany(manager, { hashChain: true }, 3)
      await manager.from('activity_log').where('id', 2).delete()
      const report = await verifyActivityChain({ database: () => manager })
      assert.equal(report.ok, false)
      assert.deepEqual(report.firstBad, { id: 3, reason: 'link' })
    })
  })

  it('detects a deleted chain head', async () => {
    await withChain(async (manager) => {
      await appendMany(manager, { hashChain: true }, 3)
      await manager.from('activity_log').where('id', 1).delete()
      const report = await verifyActivityChain({ database: () => manager })
      assert.equal(report.ok, false)
      assert.equal(report.firstBad?.reason, 'link')
    })
  })

  it('detects a reordered pair of rows', async () => {
    await withChain(async (manager) => {
      await appendMany(manager, { hashChain: true }, 3)
      const rows = await manager.from('activity_log').orderBy('id', 'asc').get()
      const [first, second] = [rows[0], rows[1]]
      assert.ok(first && second)
      const [firstHash, firstPrev, secondHash, secondPrev] = [first.hash, first.prev_hash, second.hash, second.prev_hash]
      assert.ok(firstHash !== undefined && firstPrev !== undefined && secondHash !== undefined && secondPrev !== undefined)
      // Swap the stored hashes of entries 1 and 2: each link is now wrong.
      await manager.from('activity_log').where('id', 1).update({ hash: secondHash, prev_hash: secondPrev })
      await manager.from('activity_log').where('id', 2).update({ hash: firstHash, prev_hash: firstPrev })
      const report = await verifyActivityChain({ database: () => manager })
      assert.equal(report.ok, false)
    })
  })

  it('HMAC mode verifies with the key and fails without it', async () => {
    await withChain(async (manager) => {
      await appendMany(manager, { hashChain: { key: 'k'.repeat(32) } }, 2)
      assert.deepEqual(await verifyActivityChain({ database: () => manager, key: 'k'.repeat(32) }), { ok: true, checked: 2 })
      const wrong = await verifyActivityChain({ database: () => manager, key: 'x'.repeat(32) })
      assert.equal(wrong.ok, false)
      assert.equal(wrong.firstBad?.reason, 'hash')
    })
  })

  it('keeps every row linked under concurrent appends on SQLite', async () => {
    await withChain(async (manager) => {
      const log = createActivityLog(() => manager, { hashChain: true })
      await Promise.all(Array.from({ length: 20 }, (_, index) => log.on({ type: 'job', id: index }).log(`parallel ${index}`)))
      const report = await verifyActivityChain({ database: () => manager })
      assert.deepEqual(report, { ok: true, checked: 20 })
    })
  })

  it('skips rows written before hashChain was on, then verifies the chained tail', async () => {
    await withChain(async (manager) => {
      await createActivityLog(() => manager).on({ type: 'invoice', id: 1 }).log('plain')
      await appendMany(manager, { hashChain: true }, 2)
      assert.deepEqual(await verifyActivityChain({ database: () => manager }), { ok: true, checked: 2 })
    })
  })

  it('rejects a bad batchSize with FCT_E024', async () => {
    await withChain(async (manager) => {
      await assert.rejects(verifyActivityChain({ database: () => manager, batchSize: 0 }), { code: 'FCT_E024' })
    })
  })
})
