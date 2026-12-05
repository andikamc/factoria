# @factoria-js/media

- **Version**: `1.1.0`
- **Directory**: `packages/media`
- **Description**: Factoria media: files attached to ORM models in named collections, with conversions and URLs

## README

# @factoria-js/media

Files attached to models in named collections, with conversions and URLs.

```ts
import { DEFAULT_MEDIA_TABLE, mediaMigration } from '@factoria-js/media'

const table = DEFAULT_MEDIA_TABLE
const migration = mediaMigration()
void table
void migration
```

`media(modelId, config)` returns the operations for one model instance: `addFromPath`, `addFromUpload`, `get`,
`first`, `url`, `temporaryUrl`, `reorder`, `delete` and `clear`.

```ts
import { media } from '@factoria-js/media'
import type { MediaConfig } from '@factoria-js/media'

export function attach(config: MediaConfig): void {
  const instance = media(42, config)
  void instance
}
```

A collection carries `accept` (MIME types), `maxSize` (bytes), `singleFile`, and `conversions` — each conversion a
callback the application supplies, because this package bundles no image library.

The storage key is built here from the model name, the model id, a fresh UUID and a slugged file name, so an
uploaded name with `../` in it cannot leave its folder. `accept` and `maxSize` are checked before anything is
stored (`FCT_E145`), an undefined collection is `FCT_E146`, and a conversion that throws is `FCT_E147` while the
original is kept.

`addFromPath` reads a path *your code* chose. Never pass a path a user typed, and check the bytes yourself when the
file came from a user: the MIME type is taken from the extension.

## Public entry point

`packages/media/src/index.ts`

```ts
/**
 * Files attached to models in named collections, with conversions and URLs.
 *
 * The storage key is built here from the model name, the model id, a fresh UUID and a slugged file name. It never
 * comes from the client's path, so an uploaded name with `../` in it cannot escape its folder.
 *
 * A conversion is a callback the application supplies: this package bundles no image library. A conversion runs
 * right after the file is stored, and a callback that throws leaves the original in place.
 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import { defineMigration } from '@factoria-js/database'
import type { Database, Migration } from '@factoria-js/database'
import type { Disk } from '@factoria-js/storage'

/** The table the media rows live in unless a config names another. */
export const DEFAULT_MEDIA_TABLE = 'media'

/** What a conversion writes: a path the disk can read and the MIME type of the result. */
export interface ConversionResult {
  readonly path: string
  readonly mimeType: string
}

/** What a conversion receives: the stored original's local path and its MIME type. */
export interface ConversionInput {
  readonly path: string
  readonly mimeType: string
}

/** One named conversion of a collection. */
export interface MediaConversion {
  /** Transforms the original and returns the derived file. */
  readonly convert: (input: ConversionInput) => Promise<ConversionResult>
}

/** One named collection on a model. */
export interface MediaCollection {
  /** MIME types the collection accepts. Omit to accept any. */
  readonly accept?: readonly string[]
  /** Maximum size in bytes. Omit for no limit. */
  readonly maxSize?: number
  /** Keep only the newest file in this collection. */
  readonly singleFile?: boolean
  /** Named conversions, run right after the file is stored. */
  readonly conversions?: Readonly<Record<string, MediaConversion>>
}

/** The configuration of one model's media. */
export interface MediaConfig {
  /** The model's name, used in the storage key and the row. */
  readonly model: string
  /** The disk the files are stored on. */
  readonly disk: Disk
  /** The disk's name, recorded on each row so a later read uses the same one. Default `'default'`. */
  readonly diskName?: string
  /** The database the rows live in. */
  readonly db: Database
  /** The table name. Default {@link DEFAULT_MEDIA_TABLE}. */
  readonly table?: string
  /** The collections this model has. */
  readonly collections: Readonly<Record<string, MediaCollection>>
}

/** One stored media row. */
export interface MediaRow {
  readonly id: number
  readonly modelType: string
  readonly modelId: number
  readonly collection: string
  readonly name: string
  readonly fileName: string
  readonly mimeType: string
  readonly size: number
  readonly disk: string
  readonly path: string
  readonly conversions: Readonly<Record<string, { readonly path: string; readonly mimeType: string }>>
  readonly order: number
  readonly properties: Readonly<Record<string, unknown>>
}

/** An upload the application already received and buffered. */
export interface UploadFile {
  readonly name: string
  readonly mimeType: string
  readonly bytes: Uint8Array
}

/** Options shared by the two `add*` methods. */
export interface AddOptions {
  readonly collection?: string
  readonly name?: string
  readonly properties?: Readonly<Record<string, unknown>>
}

/** The operations on one model instance's media. */
export interface MediaApi {
  addFromPath(path: string, options?: AddOptions): Promise<MediaRow>
  addFromUpload(upload: UploadFile, options?: AddOptions): Promise<MediaRow>
  get(collection?: string): Promise<MediaRow[]>
  first(collection?: string): Promise<MediaRow | undefined>
  url(media: MediaRow, conversion?: string): Promise<string>
  temporaryUrl(media: MediaRow, seconds: number, conversion?: string): Promise<string>
  reorder(collection: string, ids: readonly number[]): Promise<void>
  delete(media: MediaRow): Promise<void>
  clear(collection?: string): Promise<void>
}

/** The characters a slug may keep; everything else becomes a separator. */
function slugifyName(name: string): string {
  const base = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name
  const slug = base
    .normalize('NFKD')
    .replaceAll(/\p{M}+/gu, '')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
  return slug === '' ? 'file' : slug.slice(0, 80)
}

/** The extension a stored key keeps, lowercased and limited to the characters a key may hold. */
function extensionOf(name: string, mimeType: string): string {
  const fromName = extname(name).toLowerCase().replaceAll(/[^.a-z0-9]/g, '')
  if (fromName !== '') return fromName
  const subtype = mimeType.split('/')[1] ?? ''
  const clean = subtype.split(';')[0]?.trim().toLowerCase().replaceAll(/[^.a-z0-9]/g, '') ?? ''
  return clean === '' ? '' : `.${clean.replace(/^\./, '')}`
}

function tableOf(config: MediaConfig): string {
  return config.table ?? DEFAULT_MEDIA_TABLE
}

function rowOf(raw: Record<string, unknown>): MediaRow {
  const conversions = typeof raw.conversions === 'string' ? (JSON.parse(raw.conversions) as Record<string, { path: string; mimeType: string }>) : ((raw.conversions ?? {}) as Record<string, { path: string; mimeType: string }>)
  const properties = typeof raw.properties === 'string' ? (JSON.parse(raw.properties) as Record<string, unknown>) : ((raw.properties ?? {}) as Record<string, unknown>)
  return {
    id: Number(raw.id),
    modelType: String(raw.model_type),
    modelId: Number(raw.model_id),
    collection: String(raw.collection),
    name: String(raw.name),
    fileName: String(raw.file_name),
    mimeType: String(raw.mime_type),
    size: Number(raw.size),
    disk: String(raw.disk),
    path: String(raw.path),
    conversions,
    order: Number(raw.order ?? 0),
    properties,
  }
}

/** The media API for one model instance. See {@link MediaConfig}. */
export function media(modelId: number, config: MediaConfig): MediaApi {
  const table = tableOf(config)
  const diskName = config.diskName ?? 'default'

  function collectionOf(name: string): MediaCollection {
    const collection = config.collections[name]
    if (collection === undefined) {
      throw new FactoriaError('FCT_E146', `The collection "${name}" is not defined for ${config.model}.`)
    }
    return collection
  }

  async function rowsOf(collection?: string): Promise<MediaRow[]> {
    let query = config.db.from(table).where('model_type', config.model).where('model_id', modelId)
    if (collection !== undefined) query = query.where('collection', collection)
    const rows = (await query.orderBy('order', 'asc').orderBy('id', 'asc').get()) as Record<string, unknown>[]
    return rows.map(rowOf)
  }

  async function store(input: { readonly bytes: Uint8Array; readonly localPath?: string; readonly name: string; readonly mimeType: string }, options: AddOptions): Promise<MediaRow> {
    const collectionName = options.collection ?? 'default'
    const collection = collectionOf(collectionName)
    if (collection.accept !== undefined && !collection.accept.includes(input.mimeType)) {
      throw new FactoriaError('FCT_E145', `The collection "${collectionName}" does not accept ${input.mimeType}.`, { meta: { collection: collectionName, reason: 'mime', mimeType: input.mimeType } })
    }
    if (collection.maxSize !== undefined && input.bytes.byteLength > collection.maxSize) {
      throw new FactoriaError('FCT_E145', `The file is larger than the ${collection.maxSize} bytes "${collectionName}" allows.`, { meta: { collection: collectionName, reason: 'size', size: input.bytes.byteLength } })
    }

    // A collection with singleFile keeps only the newest: the previous rows and their objects go first, so a
    // failure below cannot leave two "newest" files behind.
    if (collection.singleFile === true) {
      const existing = await rowsOf(collectionName)
      for (const row of existing) await removeRow(row)
    }
    const order = (await rowsOf(collectionName)).length
    const fileName = extensionOf(input.name, input.mimeType)
    const key = `models/${slugifyName(config.model)}/${modelId}/${randomUUID()}-${slugifyName(input.name)}${fileName}`

    await config.disk.put(key, input.bytes, { contentType: input.mimeType })
    const conversions: Record<string, { path: string; mimeType: string }> = {}
    if (collection.conversions !== undefined) {
      for (const [conversionName, conversion] of Object.entries(collection.conversions)) {
        try {
          const derived = await conversion.convert({ path: input.localPath ?? '', mimeType: input.mimeType })
          const derivedBytes = await readFile(derived.path)
          const derivedKey = `${key}.${conversionName}`
          await config.disk.put(derivedKey, new Uint8Array(derivedBytes), { contentType: derived.mimeType })
          conversions[conversionName] = { path: derivedKey, mimeType: derived.mimeType }
        } catch (error) {
          // The original is already stored and stays: a broken conversion must not lose the upload.
          throw new FactoriaError('FCT_E147', `The conversion "${conversionName}" of "${collectionName}" failed.`, {
            cause: error,
            meta: { collection: collectionName, conversion: conversionName, key },
          })
        }
      }
    }

    const inserted = await config.db.from(table).insert({
      model_type: config.model,
      model_id: modelId,
      collection: collectionName,
      name: options.name ?? input.name,
      file_name: input.name,
      mime_type: input.mimeType,
      size: input.bytes.byteLength,
      disk: diskName,
      path: key,
      conversions: JSON.stringify(conversions),
      order,
      properties: JSON.stringify(options.properties ?? {}),
      created_at: new Date().toISOString(),
    })
    const id = inserted.rows[0]?.id ?? inserted.insertId
    return {
      id: Number(id),
      modelType: config.model,
      modelId,
      collection: collectionName,
      name: options.name ?? input.name,
      fileName: input.name,
      mimeType: input.mimeType,
      size: input.bytes.byteLength,
      disk: diskName,
      path: key,
      conversions,
      order,
      properties: options.properties ?? {},
    }
  }

  async function removeRow(row: MediaRow): Promise<void> {
    for (const conversion of Object.values(row.conversions)) await config.disk.delete(conversion.path)
    await config.disk.delete(row.path)
    await config.db.from(table).where('id', row.id).delete()
  }

  return {
    async addFromPath(path, options = {}) {
      // `path` is a local path the APPLICATION chose. Never pass a value a user typed here.
      const bytes = new Uint8Array(await readFile(path))
      const mimeType = mimeTypeOf(path)
      return store({ bytes, localPath: path, name: path.split('/').pop() ?? 'file', mimeType }, options)
    },
    async addFromUpload(upload, options = {}) {
      return store({ bytes: upload.bytes, name: upload.name, mimeType: upload.mimeType }, options)
    },
    get(collection) {
      return rowsOf(collection)
    },
    async first(collection) {
      const rows = await rowsOf(collection)
      return rows[0]
    },
    async url(row, conversion) {
      const target = conversion === undefined ? row.path : row.conversions[conversion]?.path
      if (target === undefined) throw new FactoriaError('FCT_E146', `The conversion "${conversion ?? ''}" does not exist on media ${row.id}.`)
      return config.disk.url(target)
    },
    async temporaryUrl(row, seconds, conversion) {
      const target = conversion === undefined ? row.path : row.conversions[conversion]?.path
      if (target === undefined) throw new FactoriaError('FCT_E146', `The conversion "${conversion ?? ''}" does not exist on media ${row.id}.`)
      return config.disk.temporaryUrl(target, seconds)
    },
    async reorder(collection, ids) {
      const rows = await rowsOf(collection)
      const listed = new Set(ids)
      const ordered = [...ids.map((id) => rows.find((row) => row.id === id)).filter((row): row is MediaRow => row !== undefined), ...rows.filter((row) => !listed.has(row.id))]
      let position = 0
      for (const row of ordered) {
        await config.db.from(table).where('id', row.id).update({ order: position })
        position++
      }
    },
    async delete(row) {
      await removeRow(row)
    },
    async clear(collection) {
      for (const row of await rowsOf(collection)) await removeRow(row)
    },
  }
}

/** A small extension-to-MIME map for `addFromPath`, which does not sniff the bytes. */
function mimeTypeOf(path: string): string {
  const extension = extname(path).toLowerCase()
  const types: Readonly<Record<string, string>> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.json': 'application/json',
    '.mp4': 'video/mp4',
    '.mp3': 'audio/mpeg',
  }
  return types[extension] ?? 'application/octet-stream'
}

/** The migration that creates the media table. Run it once, like any other migration. */
export function mediaMigration(options: { readonly table?: string } = {}): Migration {
  const table = options.table ?? DEFAULT_MEDIA_TABLE
  return defineMigration({
    up({ schema }) {
      schema.createTable(table, (t) => {
        t.increments('id')
        t.string('model_type', 120)
        t.bigInteger('model_id')
        t.string('collection', 64)
        t.string('name', 255)
        t.string('file_name', 255)
        t.string('mime_type', 120)
        t.bigInteger('size')
        t.string('disk', 64).default('default')
        t.string('path', 512)
        t.text('conversions').nullable()
        t.integer('order').default(0)
        t.text('properties').nullable()
        t.timestamptz('created_at')
        t.timestamptz('updated_at').nullable()
      })
      schema.createIndex(table, ['model_type', 'model_id', 'collection', 'order'])
    },
    down({ schema }) {
      schema.dropTable(table)
    },
  })
}
```
