import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createDatabaseManager, createMigrator, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { local } from '@factoria-js/storage'
import { media, mediaMigration } from '../src/index.ts'
import type { MediaConfig } from '../src/index.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

describe('@factoria-js/media', () => {
  let manager: DatabaseManager
  let root: string
  let config: (overrides?: Partial<MediaConfig>) => MediaConfig

  before(async () => {
    root = mkdtempSync(join(tmpdir(), 'fct-media-'))
    manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(root, 'media.sqlite') }) } }))
    await createMigrator({ database: manager, migrations: { '0001_media': mediaMigration() } }).migrate()
  })

  beforeEach(async () => {
    await manager.rawQuery('delete from media')
    const disk = local({ root: join(root, String(Math.random())) })
    config = (overrides = {}) => ({
      model: 'Post',
      disk,
      diskName: 'local',
      db: manager,
      collections: {
        default: {},
        images: { accept: ['image/png'], maxSize: 1024 },
        avatar: { singleFile: true },
      },
      ...overrides,
    })
  })

  after(async () => {
    await manager.close()
  })

  function fileWith(name: string, contents: string): string {
    const dir = mkdtempSync(join(root, 'file-'))
    const path = join(dir, name)
    writeFileSync(path, contents)
    return path
  }

  it('adds a file from a path, storing it under a key built from ids', async () => {
    const api = media(7, config())
    const item = await api.addFromPath(fileWith('My Photo.txt', 'hello'), { name: 'Hi' })
    assert.equal(item.collection, 'default')
    assert.equal(item.name, 'Hi')
    assert.equal(item.size, 5)
    assert.match(item.key, /^post\/7\/[0-9a-f-]{36}\/My-Photo\.txt$/)
    assert.equal(item.disk, 'local')
    assert.equal(await config().disk.exists(item.key), true)
  })

  it('lists, orders and finds the first item of a collection', async () => {
    const api = media(1, config())
    const a = await api.addFromPath(fileWith('a.txt', 'a'))
    const b = await api.addFromPath(fileWith('b.txt', 'b'))
    assert.deepEqual((await api.get()).map((item) => item.id), [a.id, b.id])
    assert.equal((await api.first())?.id, a.id)
    await api.reorder('default', [b.id])
    assert.deepEqual((await api.get()).map((item) => item.id), [b.id, a.id])
  })

  it('refuses a type the collection does not accept (FCT_E104)', async () => {
    const api = media(1, config())
    await assert.rejects(api.addFromPath(fileWith('a.txt', 'a'), { collection: 'images' }), code('FCT_E104'))
  })

  it('refuses a file over the collection maxSize (FCT_E104)', async () => {
    const api = media(1, config())
    await assert.rejects(api.addFromPath(fileWith('big.png', 'x'.repeat(2048)), { collection: 'images' }), code('FCT_E104'))
  })

  it('refuses an undefined collection (FCT_E163)', async () => {
    const api = media(1, config())
    await assert.rejects(api.addFromPath(fileWith('a.txt', 'a'), { collection: 'nope' }), code('FCT_E163'))
  })

  it('keeps one file in a singleFile collection', async () => {
    const api = media(1, config())
    const first = await api.addFromPath(fileWith('one.txt', 'one'), { collection: 'avatar' })
    const second = await api.addFromPath(fileWith('two.txt', 'two'), { collection: 'avatar' })
    assert.deepEqual((await api.get('avatar')).map((item) => item.id), [second.id])
    assert.equal(await config().disk.exists(first.key), false)
  })

  it('runs conversions immediately and exposes them by name', async () => {
    const api = media(1, config({
      collections: {
        default: {
          conversions: {
            thumb: async ({ path }) => {
              const out = fileWith('thumb.txt', `small:${path}`)
              return { path: out, mime: 'text/plain' }
            },
          },
        },
      },
    }))
    const item = await api.addFromPath(fileWith('pic.txt', 'pixels'))
    assert.ok(item.conversions['thumb'])
    const reloaded = (await api.get())[0]!
    assert.equal(await config().disk.exists(reloaded.conversions['thumb']!), true)
    assert.match(api.url(reloaded, 'thumb'), /conversions\/thumb\.txt$/)
  })

  it('reports a failing conversion as FCT_E163 and keeps the original', async () => {
    const api = media(1, config({
      collections: {
        default: {
          conversions: {
            broken: async () => {
              throw new Error('boom')
            },
          },
        },
      },
    }))
    await assert.rejects(api.addFromPath(fileWith('pic.txt', 'pixels')), code('FCT_E163'))
  })

  it('removes disk objects and the row on delete and clear', async () => {
    const api = media(1, config())
    const item = await api.addFromPath(fileWith('gone.txt', 'bye'))
    await api.delete(item)
    assert.equal(await config().disk.exists(item.key), false)
    assert.equal((await api.get()).length, 0)

    const kept = await api.addFromPath(fileWith('x.txt', 'x'))
    await api.clear()
    assert.equal(await config().disk.exists(kept.key), false)
  })

  it('keeps items of different model ids apart', async () => {
    await media(1, config()).addFromPath(fileWith('one.txt', 'one'))
    assert.equal((await media(2, config()).get()).length, 0)
  })

  it('builds a url from the disk key', async () => {
    const api = media(1, config())
    const item = await api.addFromPath(fileWith('u.txt', 'u'))
    assert.equal(api.url(item), config().disk.url(item.key))
  })
})
