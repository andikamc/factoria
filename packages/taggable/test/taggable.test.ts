import assert from 'node:assert/strict'
import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createDatabaseManager, createMigrator, database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { createTestApp } from '@factoria-js/testing'
import { TAG_TABLES, createTags, nameOf, slugify, taggable, tagsMigration } from '../src/index.ts'
import type { Subject, TagService } from '../src/index.ts'

const post = (id: number | string): Subject => ({ type: 'post', id })
const video = (id: number | string): Subject => ({ type: 'video', id })

/** A temporary sqlite file with the tag tables migrated; removed afterwards. */
async function withService(run: (service: TagService, manager: DatabaseManager) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-taggable-'))
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, 'tags.sqlite') }) } }))
  try {
    await createMigrator({ database: manager, migrations: { '0001_tags': tagsMigration() } }).migrate()
    await run(createTags(() => manager), manager)
  } finally {
    await manager.close()
    await rm(dir, { recursive: true, force: true })
  }
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => (error as { code?: string }).code === code)
}

const names = async (promise: Promise<readonly { readonly name: string }[]>): Promise<readonly string[]> => (await promise).map((tag) => tag.name)

/** post 1: a b c · post 2: a b · post 3: a · post 4: c d · post 5: none · video 1: a b c · post 10: b */
async function seed(tags: TagService): Promise<void> {
  await tags.attach(post(1), ['a', 'b', 'c'])
  await tags.attach(post(2), ['a', 'b'])
  await tags.attach(post(3), ['a'])
  await tags.attach(post(4), ['c', 'd'])
  await tags.attach(post(5), ['x'])
  await tags.detach(post(5), 'x')
  await tags.attach(video(1), ['a', 'b', 'c'])
  await tags.attach(post(10), ['b'])
}

describe('slugify', () => {
  it('lowercases, strips diacritics, folds punctuation to single dashes and trims them', () => {
    assert.equal(slugify('Crème Brûlée!'), 'creme-brulee')
    assert.equal(slugify('  --Hello,   World--  '), 'hello-world')
    assert.equal(slugify('C++ & C#'), 'c-c')
    assert.equal(slugify('Ｆｕｌｌ ｗｉｄｔｈ'), 'full-width')
    assert.equal(slugify('日本語 タグ'), '日本語-タグ')
    assert.notEqual(slugify('タグ'), slugify('タク'), 'kana voicing is not a diacritic')
    assert.equal(slugify('!!!'), '')
  })
})

describe('migration', () => {
  it('creates both tables with the unique pairs, and down drops them', async () => {
    await withService(async (_service, manager) => {
      for (const table of Object.values(TAG_TABLES)) assert.equal(await manager.schema.hasTable(table), true, table)
      const insert = (slug: string, type: string | null) => manager.from(TAG_TABLES.tags).insert({ name: slug, slug, type, sort_order: 0, created_at: Temporal.Now.instant() })
      await insert('a', 'topic')
      await insert('a', 'colour')
      await assert.rejects(insert('a', 'topic'))
      await manager.from(TAG_TABLES.taggables).insert({ tag_id: 1, taggable_type: 'post', taggable_id: '1' })
      await assert.rejects(manager.from(TAG_TABLES.taggables).insert({ tag_id: 1, taggable_type: 'post', taggable_id: '1' }))
      await createMigrator({ database: manager, migrations: { '0001_tags': tagsMigration() } }).rollback()
      for (const table of Object.values(TAG_TABLES)) assert.equal(await manager.schema.hasTable(table), false, table)
    })
  })
})

describe('findOrCreate and slugs', () => {
  it('is idempotent and a slug collision within a type is the same tag', async () => {
    await withService(async (tags, manager) => {
      const first = await tags.findOrCreate('Crème Brûlée')
      assert.equal(first.slug, 'creme-brulee')
      assert.equal(first.type, null)
      for (const variant of ['creme brulee', 'CREME-BRULEE', '  Creme   Brulee!! ']) {
        const again = await tags.findOrCreate(variant)
        assert.equal(again.id, first.id, variant)
        assert.equal(again.name, 'Crème Brûlée', 'the first name is kept')
      }
      assert.equal(await manager.from(TAG_TABLES.tags).count(), 1)
    })
  })

  it('the same slug in another type is another tag, and a type does not leak into the untyped ones', async () => {
    await withService(async (tags, manager) => {
      const plain = await tags.findOrCreate('red')
      const colour = await tags.findOrCreate('Red', { type: 'colour' })
      const mood = await tags.findOrCreate('RED', { type: 'mood' })
      assert.equal(new Set([plain.id, colour.id, mood.id]).size, 3)
      assert.equal((await tags.findOrCreate('red', { type: 'colour' })).id, colour.id)
      assert.equal((await tags.findOrCreate('red')).id, plain.id)
      assert.equal(await manager.from(TAG_TABLES.tags).count(), 3)
    })
  })

  it('takes a list in order without repeats, and concurrent creates settle on one tag', async () => {
    await withService(async (tags, manager) => {
      const list = await tags.findOrCreate(['b', 'a', 'B', 'c', 'A'])
      assert.deepEqual(list.map((tag) => tag.name), ['b', 'a', 'c'])
      assert.deepEqual(list.map((tag) => tag.sortOrder), [0, 1, 2])
      const raced = await Promise.all(Array.from({ length: 8 }, () => tags.findOrCreate('Parallel')))
      assert.equal(new Set(raced.map((tag) => tag.id)).size, 1)
      assert.equal(await manager.from(TAG_TABLES.tags).where('slug', 'parallel').count(), 1)
    })
  })

  it('keeps names per locale from a draft, and nameOf falls back to the name', async () => {
    await withService(async (tags) => {
      const cat = await tags.findOrCreate({ name: 'Cat', names: { id: 'Kucing', 'pt-BR': 'Gato', pt: 'Gatu' } })
      assert.deepEqual(cat.names, { id: 'Kucing', 'pt-BR': 'Gato', pt: 'Gatu' })
      assert.equal(nameOf(cat, 'id'), 'Kucing')
      assert.equal(nameOf(cat, 'id-ID'), 'Kucing', 'bare language')
      assert.equal(nameOf(cat, 'pt-BR'), 'Gato')
      assert.equal(nameOf(cat, 'fr'), 'Cat', 'no such locale')
      assert.equal(nameOf(cat), 'Cat')
      const again = await tags.findOrCreate({ name: 'cat', names: { en: 'ignored' } })
      assert.deepEqual(again.names, cat.names, 'an existing tag keeps its names')
      const stored = await tags.translate(cat, 'en', 'The Cat')
      assert.equal(nameOf(stored, 'en'), 'The Cat')
      assert.equal(nameOf(stored, 'id'), 'Kucing')
      const plain = await tags.findOrCreate('Dog')
      assert.deepEqual(plain.names, {})
      assert.equal(nameOf(plain, 'id'), 'Dog')
    })
  })
})

describe('attach, detach, tagsOf', () => {
  it('attaches names and tags idempotently, and tagsOf sorts by sort_order then name', async () => {
    await withService(async (tags, manager) => {
      const attached = await tags.attach(post(1), ['zebra', 'apple', 'Zebra'])
      assert.deepEqual(attached.map((tag) => tag.name), ['zebra', 'apple'])
      await tags.attach(post(1), 'apple')
      await tags.attach(post(1), attached)
      assert.equal(await manager.from(TAG_TABLES.taggables).count(), 2)
      assert.deepEqual(await names(tags.tagsOf(post(1))), ['zebra', 'apple'], 'creation order = sort_order')
      const [zebra, apple] = attached
      await tags.reorder(null, [apple!.id, zebra!.id])
      assert.deepEqual(await names(tags.tagsOf(post(1))), ['apple', 'zebra'])
    })
  })

  it('breaks a sort_order tie by name', async () => {
    await withService(async (tags, manager) => {
      await tags.attach(post(1), ['pear', 'fig', 'date'])
      await manager.from(TAG_TABLES.tags).whereIn('slug', ['pear', 'fig', 'date']).update({ sort_order: 0 })
      assert.deepEqual(await names(tags.tagsOf(post(1))), ['date', 'fig', 'pear'])
    })
  })

  it('treats ids 7 and "7" as one subject and keeps subjects apart', async () => {
    await withService(async (tags) => {
      await tags.attach(post(7), 'a')
      assert.deepEqual(await names(tags.tagsOf(post('7'))), ['a'])
      assert.deepEqual(await names(tags.tagsOf(video(7))), [])
      assert.deepEqual(await names(tags.tagsOf(post(8))), [])
    })
  })

  it('accepts a tag object, keeps its type, and an unknown id is FCT_E073', async () => {
    await withService(async (tags) => {
      const colour = await tags.findOrCreate('blue', { type: 'colour' })
      await tags.attach(post(1), [colour], { type: 'other' })
      assert.deepEqual((await tags.tagsOf(post(1))).map((tag) => tag.type), ['colour'])
      await rejectsWith(tags.attach(post(1), [{ id: 999 }]), 'FCT_E073')
    })
  })

  it('detaches by name or tag, counts what it removed and ignores what is not there', async () => {
    await withService(async (tags) => {
      await tags.attach(post(1), ['a', 'b', 'c'])
      await tags.attach(post(2), ['a'])
      assert.equal(await tags.detach(post(1), ['a', 'nope']), 1)
      assert.equal(await tags.detach(post(1), 'a'), 0)
      assert.deepEqual(await names(tags.tagsOf(post(1))), ['b', 'c'])
      assert.deepEqual(await names(tags.tagsOf(post(2))), ['a'], 'another subject is untouched')
      const [b] = await tags.tagsOf(post(1))
      assert.equal(await tags.detach(post(1), b!), 1)
      assert.equal(await tags.detach(post(1), [], undefined), 0)
    })
  })

  it('detach looks names up in the given type only', async () => {
    await withService(async (tags) => {
      await tags.attach(post(1), 'red')
      await tags.attach(post(1), 'red', { type: 'colour' })
      assert.equal(await tags.detach(post(1), 'red', { type: 'colour' }), 1)
      assert.deepEqual((await tags.tagsOf(post(1))).map((tag) => tag.type), [null])
    })
  })

  it('tagsOf filters by type, with null meaning the untyped ones', async () => {
    await withService(async (tags) => {
      await tags.attach(post(1), ['plain'])
      await tags.attach(post(1), ['red', 'blue'], { type: 'colour' })
      await tags.attach(post(1), ['news'], { type: 'topic' })
      assert.deepEqual(await names(tags.tagsOf(post(1), { type: 'colour' })), ['red', 'blue'])
      assert.deepEqual(await names(tags.tagsOf(post(1), { type: null })), ['plain'])
      assert.equal((await tags.tagsOf(post(1))).length, 4)
    })
  })
})

describe('sync', () => {
  it('replaces only the tags of that type and leaves the other types and subjects alone', async () => {
    await withService(async (tags) => {
      await tags.attach(post(1), ['plain'])
      await tags.attach(post(1), ['red', 'blue', 'green'], { type: 'colour' })
      await tags.attach(post(1), ['news', 'tech'], { type: 'topic' })
      await tags.attach(post(2), ['red', 'blue'], { type: 'colour' })

      const result = await tags.sync(post(1), ['blue', 'Yellow', 'BLUE'], { type: 'colour' })
      assert.deepEqual(result.map((tag) => tag.name), ['blue', 'Yellow'])
      assert.deepEqual((await names(tags.tagsOf(post(1), { type: 'colour' }))).toSorted(), ['Yellow', 'blue'])
      assert.deepEqual((await names(tags.tagsOf(post(1), { type: 'topic' }))).toSorted(), ['news', 'tech'])
      assert.deepEqual(await names(tags.tagsOf(post(1), { type: null })), ['plain'])
      assert.deepEqual((await names(tags.tagsOf(post(2)))).toSorted(), ['blue', 'red'])

      await tags.sync(post(1), [], { type: 'topic' })
      assert.deepEqual(await names(tags.tagsOf(post(1), { type: 'topic' })), [])
      assert.equal((await tags.tagsOf(post(1), { type: 'colour' })).length, 2)

      await tags.sync(post(1), 'only')
      assert.deepEqual(await names(tags.tagsOf(post(1), { type: null })), ['only'], 'without a type it is the untyped tags')
      assert.equal((await tags.tagsOf(post(1))).length, 3)
    })
  })

  it('is idempotent, and refuses a tag object of another type', async () => {
    await withService(async (tags, manager) => {
      await tags.sync(post(1), ['a', 'b'], { type: 'x' })
      await tags.sync(post(1), ['a', 'b'], { type: 'x' })
      assert.equal(await manager.from(TAG_TABLES.taggables).count(), 2)
      const other = await tags.findOrCreate('c', { type: 'y' })
      await rejectsWith(tags.sync(post(1), [other], { type: 'x' }), 'FCT_E042')
      assert.equal((await tags.tagsOf(post(1), { type: 'x' })).length, 2, 'a refused sync changes nothing')
      await tags.sync(post(1), [other], { type: 'y' })
      assert.deepEqual(await names(tags.tagsOf(post(1), { type: 'y' })), ['c'])
    })
  })
})

describe('queries over many subjects', () => {
  it('withAnyTags returns subjects with at least one tag, once each, of the asked type only', async () => {
    await withService(async (tags) => {
      await seed(tags)
      assert.deepEqual(await tags.withAnyTags('post', ['a', 'd']), ['1', '2', '3', '4'])
      assert.deepEqual(await tags.withAnyTags('post', 'c'), ['1', '4'])
      assert.deepEqual(await tags.withAnyTags('video', ['a', 'd']), ['1'])
      assert.deepEqual(await tags.withAnyTags('post', ['b', 'nope']), ['1', '10', '2'].toSorted((x, y) => x.localeCompare(y, undefined, { numeric: true })))
      assert.deepEqual(await tags.withAnyTags('post', ['nope']), [])
      assert.deepEqual(await tags.withAnyTags('post', []), [])
      assert.deepEqual(await tags.withAnyTags('comment', ['a']), [])
    })
  })

  it('withAllTags returns only subjects having every tag', async () => {
    await withService(async (tags) => {
      await seed(tags)
      assert.deepEqual(await tags.withAllTags('post', ['a', 'b', 'c']), ['1'])
      assert.deepEqual(await tags.withAllTags('post', ['a', 'b']), ['1', '2'])
      assert.deepEqual(await tags.withAllTags('post', ['a']), ['1', '2', '3'])
      assert.deepEqual(await tags.withAllTags('post', ['c', 'd']), ['4'])
      assert.deepEqual(await tags.withAllTags('post', ['a', 'd']), [], 'no subject has both')
      assert.deepEqual(await tags.withAllTags('post', ['a', 'nope']), [], 'a tag nobody has')
      assert.deepEqual(await tags.withAllTags('post', ['b', 'B', 'a']), ['1', '2'], 'a repeated name counts once')
      assert.deepEqual(await tags.withAllTags('video', ['a', 'b', 'c']), ['1'])
      assert.deepEqual(await tags.withAllTags('post', []), [])
    })
  })

  it('withAll and withAny respect the type of the names', async () => {
    await withService(async (tags) => {
      await tags.attach(post(1), ['red', 'big'], { type: 'colour' })
      await tags.attach(post(2), ['red'], { type: 'colour' })
      await tags.attach(post(2), ['red', 'big'])
      await tags.attach(post(3), ['big'], { type: 'size' })
      assert.deepEqual(await tags.withAllTags('post', ['red', 'big'], { type: 'colour' }), ['1'])
      assert.deepEqual(await tags.withAllTags('post', ['red', 'big']), ['2'])
      assert.deepEqual(await tags.withAnyTags('post', ['red'], { type: 'colour' }), ['1', '2'])
      assert.deepEqual(await tags.withAnyTags('post', ['big'], { type: 'size' }), ['3'])
      const sized = await tags.findOrCreate('big', { type: 'size' })
      assert.deepEqual(await tags.withAnyTags('post', [sized, 'red'], { type: 'colour' }), ['1', '2', '3'], 'a tag object keeps its type')
    })
  })

  it('withoutTags returns tagged subjects with none of the tags', async () => {
    await withService(async (tags) => {
      await seed(tags)
      assert.deepEqual(await tags.withoutTags('post', ['a']), ['4', '10'])
      assert.deepEqual(await tags.withoutTags('post', ['a', 'd']), ['10'])
      assert.deepEqual(await tags.withoutTags('post', ['nope']), ['1', '2', '3', '4', '10'])
      assert.deepEqual(await tags.withoutTags('post', ['a', 'b', 'c', 'd']), [])
      assert.deepEqual(await tags.withoutTags('video', ['d']), ['1'])
    })
  })

  it('treats SQL in a tag name as plain text', async () => {
    await withService(async (tags, manager) => {
      const nasty = `x') or 1=1 --`
      await tags.attach(post(1), ['a'])
      assert.deepEqual(await tags.withAllTags('post', [nasty, 'a']), [])
      assert.deepEqual(await tags.withAnyTags('post', [nasty]), [])
      assert.deepEqual(await tags.withoutTags('post', [nasty]), ['1'])
      await tags.attach({ type: 'post', id: `1'; drop table tags; --` }, [nasty])
      assert.equal(await manager.schema.hasTable(TAG_TABLES.tags), true)
    })
  })
})

describe('popular', () => {
  it('counts usage, most used first then by name, per type, within the limit', async () => {
    await withService(async (tags) => {
      await tags.attach(post(1), ['b', 'a', 'c'])
      await tags.attach(post(2), ['b', 'a'])
      await tags.attach(post(3), ['b'])
      await tags.attach(video(1), ['c'])
      await tags.attach(post(1), ['red', 'blue'], { type: 'colour' })
      await tags.attach(post(2), ['red'], { type: 'colour' })
      await tags.findOrCreate('unused')

      const all = await tags.popular()
      assert.deepEqual(all.map((tag) => [tag.name, tag.count]), [['b', 3], ['a', 2], ['c', 2], ['red', 2], ['blue', 1]])
      assert.deepEqual((await tags.popular({ limit: 2 })).map((tag) => tag.name), ['b', 'a'])
      assert.deepEqual((await tags.popular({ type: 'colour' })).map((tag) => [tag.name, tag.count]), [['red', 2], ['blue', 1]])
      assert.deepEqual((await tags.popular({ type: null })).map((tag) => tag.name), ['b', 'a', 'c'])
      assert.deepEqual(await tags.popular({ type: 'none' }), [])
      assert.equal(all[0]!.slug, 'b')
    })
  })
})

describe('rename, delete, reorder', () => {
  it('rename changes the slug and keeps the attachments; taking another slug is FCT_E083', async () => {
    await withService(async (tags) => {
      const [old] = await tags.attach(post(1), ['Old Name'])
      await tags.findOrCreate('Taken')
      const renamed = await tags.rename(old!, '  Brand   New ')
      assert.equal(renamed.slug, 'brand-new')
      assert.equal(renamed.name, 'Brand   New', 'the name is trimmed, not reflowed')
      assert.equal(renamed.id, old!.id)
      assert.deepEqual(await names(tags.tagsOf(post(1))), ['Brand   New'])
      await rejectsWith(tags.rename(renamed, 'taken'), 'FCT_E083')
      assert.equal((await tags.rename(renamed, 'BRAND new')).slug, 'brand-new', 'its own slug is allowed')
      const other = await tags.findOrCreate('Taken', { type: 'topic' })
      assert.equal((await tags.rename(other, 'Brand New')).slug, 'brand-new', 'the same slug in another type is fine')
      await rejectsWith(tags.rename({ id: 999 }, 'x'), 'FCT_E073')
      await rejectsWith(tags.rename(renamed, '   '), 'FCT_E042')
    })
  })

  it('delete removes the tag from every subject and returns false the second time', async () => {
    await withService(async (tags, manager) => {
      const [a] = await tags.attach(post(1), ['a', 'b'])
      await tags.attach(video(2), ['a'])
      assert.equal(await tags.delete(a!), true)
      assert.equal(await tags.delete(a!), false)
      assert.deepEqual(await names(tags.tagsOf(post(1))), ['b'])
      assert.deepEqual(await names(tags.tagsOf(video(2))), [])
      assert.equal(await manager.from(TAG_TABLES.taggables).count(), 1)
      assert.equal((await tags.findOrCreate('a')).id === a!.id, false, 'a deleted name can be created again')
    })
  })

  it('reorder puts the listed tags first, keeps the rest in order, and only touches its type', async () => {
    await withService(async (tags) => {
      const [a, b, c, d] = await tags.findOrCreate(['a', 'b', 'c', 'd'], { type: 'topic' })
      const [x, y] = await tags.findOrCreate(['x', 'y'])
      await tags.reorder('topic', [c!.id, a!.id])
      await tags.attach(post(1), [a!, b!, c!, d!])
      assert.deepEqual(await names(tags.tagsOf(post(1))), ['c', 'a', 'b', 'd'])
      await tags.reorder('topic', [d!.id, c!.id, b!.id, a!.id])
      assert.deepEqual(await names(tags.tagsOf(post(1))), ['d', 'c', 'b', 'a'])
      assert.deepEqual((await tags.popular({ type: null })).length, 0)
      await tags.attach(post(2), [x!, y!])
      assert.deepEqual(await names(tags.tagsOf(post(2))), ['x', 'y'], 'untyped tags did not move')
      await tags.reorder(null, [y!.id])
      assert.deepEqual(await names(tags.tagsOf(post(2))), ['y', 'x'])
      await rejectsWith(tags.reorder('topic', [x!.id]), 'FCT_E073')
      await rejectsWith(tags.reorder('topic', [a!.id, a!.id]), 'FCT_E042')
      assert.deepEqual(await names(tags.tagsOf(post(1))), ['d', 'c', 'b', 'a'], 'a refused reorder changes nothing')
    })
  })
})

describe('validation', () => {
  it('refuses bad names, types, locales, limits and subjects with FCT_E042', async () => {
    await withService(async (tags) => {
      await rejectsWith(tags.findOrCreate(''), 'FCT_E042')
      await rejectsWith(tags.findOrCreate('   '), 'FCT_E042')
      await rejectsWith(tags.findOrCreate('!!!'), 'FCT_E042')
      await rejectsWith(tags.findOrCreate('x'.repeat(101)), 'FCT_E042')
      await rejectsWith(tags.findOrCreate(42 as unknown as string), 'FCT_E042')
      await rejectsWith(tags.findOrCreate({ name: 'ok', names: { 'not a locale': 'x' } }), 'FCT_E042')
      await rejectsWith(tags.findOrCreate({ name: 'ok', names: { en: '' } }), 'FCT_E042')
      await rejectsWith(tags.findOrCreate('ok', { type: 'bad type' }), 'FCT_E042')
      await rejectsWith(tags.findOrCreate('ok', { type: "x'; --" }), 'FCT_E042')
      await rejectsWith(tags.findOrCreate('ok', { type: '' }), 'FCT_E042')
      await rejectsWith(tags.findOrCreate('ok', { type: 'a'.repeat(65) }), 'FCT_E042')
      await rejectsWith(tags.attach({ type: '', id: 1 }, 'a'), 'FCT_E042')
      await rejectsWith(tags.attach({ type: 'post', id: '' }, 'a'), 'FCT_E042')
      await rejectsWith(tags.attach({ type: 'post', id: Number.NaN }, 'a'), 'FCT_E042')
      await rejectsWith(tags.tagsOf({ type: 'bad type', id: 1 }), 'FCT_E042')
      await rejectsWith(tags.withAnyTags('bad type', 'a'), 'FCT_E042')
      await rejectsWith(tags.popular({ limit: 0 }), 'FCT_E042')
      await rejectsWith(tags.popular({ limit: 1001 }), 'FCT_E042')
      await rejectsWith(tags.popular({ limit: 1.5 }), 'FCT_E042')
      await rejectsWith(tags.popular({ type: 'bad type' }), 'FCT_E042')
      await rejectsWith(tags.translate({ id: 1 }, 'not a locale', 'x'), 'FCT_E042')
      await rejectsWith(tags.rename({ id: 'x' as unknown as number }, 'x'), 'FCT_E042')
      assert.equal((await tags.findOrCreate('x'.repeat(100))).name.length, 100)
      assert.equal((await tags.popular({ limit: 1000 })).length, 0)
    })
  })
})

describe('plugin', () => {
  it('binds the service as "tags" over the db binding', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fct-taggable-app-'))
    const config = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, 'tags.sqlite') }) } })
    const test = await createTestApp({ plugins: [database(config), taggable()] })
    try {
      await createMigrator({ database: test.app.container.make('db') as DatabaseManager, migrations: { '0001_tags': tagsMigration() } }).migrate()
      const tags = test.app.container.make('tags')
      await tags.attach(post(1), ['hello'])
      assert.deepEqual(await names(tags.tagsOf(post(1))), ['hello'])
      assert.equal(test.app.container.make('tags'), tags, 'a singleton')
    } finally {
      await test.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
