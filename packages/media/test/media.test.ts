import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { createDatabaseManager, createMigrator, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { media, mediaMigration } from '../src/index.ts'
import type { Disk } from '@factoria-js/storage'

/** A disk that keeps its objects in a Map, so a test can assert the key and the content. */
function memoryDisk(): Disk & { readonly objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>()
  return {
    visibility: 'public',
    objects,
    async put(path, contents) {
      if (typeof contents === 'string') objects.set(path, new TextEncoder().encode(contents))
      else if (contents instanceof Uint8Array) objects.set(path, contents)
      else objects.set(path, new Uint8Array(await new Response(contents).arrayBuffer()))
    },
    async get(path) {
      const value = objects.get(path)
      if (value === undefined) throw new FactoriaError('FCT_E105', 'File not found.')
      return value
    },
    async stream(path) {
      const bytes = await this.get(path)
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      return new Blob([copy]).stream()
    },
    async exists(path) {
      return objects.has(path)
    },
    async delete(path) {
      objects.delete(path)
    },
    url(path) {
      return `https://cdn.test/${path}`
    },
    async temporaryUrl(path, seconds) {
      return `https://cdn.test/${path}?expires=${seconds}`
    },
  }
}

async function setup(collections: Record<string, unknown>) {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  await createMigrator({ database: db, migrations: { '001_media': mediaMigration() } }).migrate()
  const disk = memoryDisk()
  const api = media(42, { model: 'Post', disk, diskName: 'public', db, collections: collections as never })
  return { db, disk, api }
}

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

test('a stored upload lands under a key built by the package, never from the client name', async () => {
  const { disk, api } = await setup({ images: { accept: ['image/png'] } })
  const row = await api.addFromUpload({ name: '../../etc/passwd.png', mimeType: 'image/png', bytes: PNG }, { collection: 'images' })
  assert.match(row.path, /^models\/post\/42\/[0-9a-f-]{36}-etc-passwd\.png$/)
  assert.ok(!row.path.includes('..'))
  assert.equal(disk.objects.size, 1)
  assert.deepEqual(Array.from(disk.objects.get(row.path)!), Array.from(PNG))
})

test('an unaccepted MIME type is refused with FCT_E145 and nothing is stored', async () => {
  const { disk, api } = await setup({ docs: { accept: ['application/pdf'] } })
  await assert.rejects(api.addFromUpload({ name: 'a.png', mimeType: 'image/png', bytes: PNG }, { collection: 'docs' }), (error: unknown) => (error as FactoriaError).code === 'FCT_E145')
  assert.equal(disk.objects.size, 0)
})

test('a file over maxSize is refused with FCT_E145', async () => {
  const { api } = await setup({ tiny: { maxSize: 2 } })
  await assert.rejects(api.addFromUpload({ name: 'a.png', mimeType: 'image/png', bytes: PNG }, { collection: 'tiny' }), (error: unknown) => (error as FactoriaError).code === 'FCT_E145')
})

test('an undefined collection is FCT_E146', async () => {
  const { api } = await setup({ images: {} })
  await assert.rejects(api.addFromUpload({ name: 'a.png', mimeType: 'image/png', bytes: PNG }, { collection: 'nope' }), (error: unknown) => (error as FactoriaError).code === 'FCT_E146')
})

test('a failing conversion is FCT_E147 and the original is kept', async () => {
  const { disk, api, db } = await setup({ images: { conversions: { thumb: { convert: async () => { throw new Error('no image library') } } } } })
  await assert.rejects(api.addFromUpload({ name: 'a.png', mimeType: 'image/png', bytes: PNG }, { collection: 'images' }), (error: unknown) => (error as FactoriaError).code === 'FCT_E147')
  const rows = (await db.from('media').get()) as unknown[]
  assert.equal(rows.length, 0, 'the row is not written')
  assert.equal(disk.objects.size, 1, 'the original object stays')
})

test('a working conversion is stored beside the original and has its own URL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fct-media-'))
  const derived = join(dir, 'thumb.png')
  writeFileSync(derived, new Uint8Array([1, 2, 3]))
  try {
    const { disk, api } = await setup({ images: { conversions: { thumb: { convert: async () => ({ path: derived, mimeType: 'image/png' }) } } } })
    const row = await api.addFromUpload({ name: 'a.png', mimeType: 'image/png', bytes: PNG }, { collection: 'images' })
    assert.equal(row.conversions.thumb?.mimeType, 'image/png')
    assert.equal(disk.objects.size, 2)
    assert.equal(await api.url(row), `https://cdn.test/${row.path}`)
    assert.equal(await api.url(row, 'thumb'), `https://cdn.test/${row.conversions.thumb!.path}`)
    assert.equal(await api.temporaryUrl(row, 60, 'thumb'), `https://cdn.test/${row.conversions.thumb!.path}?expires=60`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('singleFile keeps only the newest upload, removing the previous row and object', async () => {
  const { disk, api } = await setup({ avatar: { singleFile: true } })
  const first = await api.addFromUpload({ name: 'a.png', mimeType: 'image/png', bytes: PNG }, { collection: 'avatar' })
  const second = await api.addFromUpload({ name: 'b.png', mimeType: 'image/png', bytes: PNG }, { collection: 'avatar' })
  const rows = await api.get('avatar')
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.id, second.id)
  assert.notEqual(first.id, second.id)
  assert.equal(disk.objects.has(first.path), false)
  assert.equal(disk.objects.has(second.path), true)
})

test('get and first read one collection in order, ignoring the others', async () => {
  const { api } = await setup({ images: {}, docs: {} })
  await api.addFromUpload({ name: 'a.png', mimeType: 'image/png', bytes: PNG }, { collection: 'images' })
  await api.addFromUpload({ name: 'b.png', mimeType: 'image/png', bytes: PNG }, { collection: 'images' })
  await api.addFromUpload({ name: 'c.pdf', mimeType: 'application/pdf', bytes: PNG }, { collection: 'docs' })
  assert.deepEqual((await api.get('images')).map((row) => row.fileName), ['a.png', 'b.png'])
  assert.equal((await api.first('docs'))?.fileName, 'c.pdf')
  assert.equal((await api.get()).length, 3)
})

test('reorder lists the named ids first and keeps the rest after them', async () => {
  const { api } = await setup({ images: {} })
  const one = await api.addFromUpload({ name: 'a.png', mimeType: 'image/png', bytes: PNG }, { collection: 'images' })
  const two = await api.addFromUpload({ name: 'b.png', mimeType: 'image/png', bytes: PNG }, { collection: 'images' })
  const three = await api.addFromUpload({ name: 'c.png', mimeType: 'image/png', bytes: PNG }, { collection: 'images' })
  await api.reorder('images', [three.id, one.id])
  assert.deepEqual((await api.get('images')).map((row) => row.id), [three.id, one.id, two.id])
})

test('delete removes the row and every object of it; clear empties one collection', async () => {
  const { disk, api } = await setup({ images: {}, docs: {} })
  const image = await api.addFromUpload({ name: 'a.png', mimeType: 'image/png', bytes: PNG }, { collection: 'images' })
  await api.addFromUpload({ name: 'c.pdf', mimeType: 'application/pdf', bytes: PNG }, { collection: 'docs' })
  await api.delete(image)
  assert.equal(disk.objects.has(image.path), false)
  assert.equal((await api.get('images')).length, 0)
  await api.clear('docs')
  assert.equal((await api.get('docs')).length, 0)
  assert.equal(disk.objects.size, 0)
})

test('properties and a display name are stored with the row', async () => {
  const { api } = await setup({ images: {} })
  const row = await api.addFromUpload({ name: 'a.png', mimeType: 'image/png', bytes: PNG }, { collection: 'images', name: 'Cover', properties: { alt: 'a cat' } })
  assert.equal(row.name, 'Cover')
  assert.deepEqual(row.properties, { alt: 'a cat' })
})
