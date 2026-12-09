/**
 * `@factoria-js/media`: files attached to ORM models in named collections, with conversions and URLs.
 * The model is described in https://spatie.be/docs/laravel-medialibrary; this version adds no image library:
 * conversions are callbacks you supply (see the README for sharp or `@factoria-js/image-optimizer`).
 */
import { randomUUID } from 'node:crypto'
import { stat } from '@factoria-js/support/fs/promises'
import { extname } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import type { Database, DbValue, Row } from '@factoria-js/database'
import type { Disk, StoredUpload } from '@factoria-js/storage'
import { normalizePath, slugFilename } from '@factoria-js/storage'

export { DEFAULT_MEDIA_TABLE, mediaMigration } from './migration.ts'

/** The input a conversion receives: the file to convert on local disk and its MIME type. */
export interface ConversionInput {
  /** Absolute path to the original file on the local file system. Read it; do not write to it. */
  readonly path: string
  readonly mime: string
}

/** The output of a conversion: a file the conversion wrote, and its MIME type. */
export interface ConversionOutput {
  /** Absolute path to the converted file on the local file system. */
  readonly path: string
  readonly mime: string
}

/** A conversion: turns the original into a derived file (a thumbnail, a web-size copy). Throwing it gives `FCT_E163`. */
export type Conversion = (input: ConversionInput) => Promise<ConversionOutput>

/** Hands a conversion to a queue. The queue must run `run()` later; `@factoria-js/queue` fits this shape. */
export interface ConversionQueue {
  dispatch(job: { readonly name: string; readonly run: () => Promise<void> }): unknown
}

/** One collection of a model: which files it accepts and how many it keeps. */
export interface CollectionDefinition {
  /** Keeps one file: adding a new one replaces the old. Default false. */
  readonly singleFile?: boolean
  /** MIME types accepted; an empty or missing list accepts any type. */
  readonly accept?: readonly string[]
  /** Largest accepted file in bytes. */
  readonly maxSize?: number
  /** Conversions run for each file added to the collection. */
  readonly conversions?: Readonly<Record<string, Conversion>>
  /** Runs the conversions through `queue` instead of right away. */
  readonly queue?: ConversionQueue
}

/** Media configuration of one model: its collections and the disk the files live on. */
export interface MediaConfig {
  /** Name of the model, stored as `model_type`. */
  readonly model: string
  /** Storage disk the files are written to. Keys never come from client paths. */
  readonly disk: Disk
  /** Storage disk name recorded on each row (for example `public`). */
  readonly diskName: string
  readonly collections: Readonly<Record<string, CollectionDefinition>>
  /** The database the rows are stored in. */
  readonly db: Database
  /** Table name; defaults to `media`. */
  readonly table?: string
}

/** Extra data stored with a media item. */
export type MediaProperties = Readonly<Record<string, string | number | boolean | null>>

/** Options of `addFromPath`. */
export interface AddFromPathOptions {
  readonly collection?: string
  /** Display name; defaults to the file name without its extension. */
  readonly name?: string
  readonly properties?: MediaProperties
}

/** Options of `addFromUpload`. */
export interface AddFromUploadOptions {
  readonly collection?: string
  readonly name?: string
  readonly properties?: MediaProperties
}

/** One stored media item, as read from the `media` table. */
export interface Media {
  readonly id: string
  readonly modelType: string
  readonly modelId: string
  readonly collection: string
  readonly name: string
  readonly fileName: string
  readonly mimeType: string
  readonly disk: string
  readonly key: string
  readonly size: number
  readonly checksum: string | null
  readonly customProperties: Readonly<Record<string, string | number | boolean | null>>
  /** Conversion name → disk key of the converted file. */
  readonly conversions: Readonly<Record<string, string>>
  readonly order: number
  readonly createdAt: Date
}

/** The attach API for one model instance. */
export interface MediaApi {
  addFromPath(path: string, options?: AddFromPathOptions): Promise<Media>
  addFromUpload(upload: StoredUpload, options?: AddFromUploadOptions): Promise<Media>
  /** The items of a collection, in their order. */
  get(collection?: string): Promise<readonly Media[]>
  /** The first item of a collection, or `undefined` when it is empty. */
  first(collection?: string): Promise<Media | undefined>
  /** Public URL of the original, or of a named conversion. */
  url(media: Media, conversion?: string): string
  /** A URL that stops working after `expiresInSeconds`. */
  temporaryUrl(media: Media, expiresInSeconds: number, conversion?: string): Promise<string>
  /** Deletes the item, its disk objects and its conversions. */
  delete(media: Media): Promise<void>
  /** Deletes every item of a collection. */
  clear(collection?: string): Promise<void>
  /** Sets the order of a collection to the given ids; ids not listed keep their place after the listed ones. */
  reorder(collection: string, ids: readonly string[]): Promise<void>
}

const DEFAULT_COLLECTION = 'default'

function mediaError(message: string, meta: Record<string, unknown> = {}, cause?: unknown): FactoriaError {
  return new FactoriaError('FCT_E163', message, { meta, ...(cause === undefined ? {} : { cause }) })
}

function sizeError(message: string, meta: Record<string, unknown>): FactoriaError {
  return new FactoriaError('FCT_E104', message, { meta })
}

/** Turns an arbitrary string into a safe key segment: the storage slug rules, fallback `file`. */
function safeSegment(value: string): string {
  return slugFilename(value, 'file')
}

function rowOf(row: Row): Media {
  const properties = typeof row['custom_properties'] === 'string' ? (JSON.parse(row['custom_properties']) as MediaProperties) : {}
  const conversions = typeof row['conversions'] === 'string' ? (JSON.parse(row['conversions']) as Record<string, string>) : {}
  return {
    id: String(row['id']),
    modelType: String(row['model_type']),
    modelId: String(row['model_id']),
    collection: String(row['collection']),
    name: String(row['name']),
    fileName: String(row['file_name']),
    mimeType: String(row['mime_type']),
    disk: String(row['disk']),
    key: String(row['key']),
    size: Number(row['size']),
    checksum: row['checksum'] === null || row['checksum'] === undefined ? null : String(row['checksum']),
    customProperties: properties,
    conversions,
    order: Number(row['order']),
    createdAt: new Date(String(row['created_at'])),
  }
}

/** Keys of a conversion's output: derived from the original's key, so they stay under the same owner. */
function conversionKey(key: string, conversion: string, mime: string): string {
  const base = key.slice(0, key.length - extname(key).length)
  const ext = mime === 'image/webp' ? '.webp' : mime === 'image/png' ? '.png' : mime === 'image/jpeg' ? '.jpg' : extname(key)
  return `${base}/conversions/${safeSegment(conversion)}${ext}`
}

/** `media(instance, config)`: the attach API for one model instance, identified by its primary key. */
export function media(modelId: string | number, config: MediaConfig): MediaApi {
  const table = config.table ?? 'media'
  const owner = { model_type: config.model, model_id: String(modelId) }
  const rows = () => config.db.from(table)
  const collectionOf = (collection: string | undefined): { name: string; definition: CollectionDefinition } => {
    const name = collection ?? DEFAULT_COLLECTION
    const definition = config.collections[name]
    if (definition === undefined) throw mediaError(`Media collection "${name}" is not defined for ${config.model}.`, { collection: name })
    return { name, definition }
  }

  async function store(source: string, mime: string, size: number, name: string, collection: string, properties: MediaProperties, checksum: string | null, fileName: string): Promise<Media> {
    const { name: collectionName, definition } = collectionOf(collection)
    if (definition.accept !== undefined && definition.accept.length > 0 && !definition.accept.includes(mime)) {
      throw sizeError(`The type ${mime} is not accepted by the "${collectionName}" collection.`, { mime, collection: collectionName })
    }
    if (definition.maxSize !== undefined && size > definition.maxSize) {
      throw sizeError(`The file is larger than the "${collectionName}" collection allows.`, { size, maxSize: definition.maxSize })
    }
    if (definition.singleFile === true) await clear(collectionName)

    const id = randomUUID()
    const safeName = slugFilename(fileName, 'file')
    const key = normalizePath(`${safeSegment(config.model.toLowerCase())}/${safeSegment(String(modelId))}/${id}/${safeName}`)
    if (config.disk.putFile === undefined) throw mediaError('The disk cannot stream local files (putFile is missing).', { disk: config.diskName })
    await config.disk.putFile(key, source, { contentType: mime, visibility: config.disk.visibility })

    const last = await rows().where('model_type', config.model).where('model_id', owner.model_id).where('collection', collectionName).max('order')
    const order = Number(last ?? 0) + 1
    const row: Record<string, DbValue> = {
      id,
      ...owner,
      collection: collectionName,
      name: name.slice(0, 255),
      file_name: safeName,
      mime_type: mime,
      disk: config.diskName,
      key,
      size,
      checksum,
      custom_properties: JSON.stringify(properties),
      conversions: '{}',
      order,
      created_at: new Date().toISOString(),
    }
    await rows().insert(row)

    const converted: Record<string, string> = {}
    const conversions = Object.entries(definition.conversions ?? {})
    const runAll = async (): Promise<void> => {
      for (const [conversionName, convert] of conversions) {
        try {
          const output = await convert({ path: source, mime })
          const outKey = normalizePath(conversionKey(key, conversionName, output.mime))
          await config.disk.putFile?.(outKey, output.path, { contentType: output.mime, visibility: config.disk.visibility })
          converted[conversionName] = outKey
        } catch (cause) {
          throw mediaError(`The "${conversionName}" conversion of media ${id} failed.`, { media: id, conversion: conversionName }, cause)
        }
      }
      await rows().where('id', id).update({ conversions: JSON.stringify(converted) })
    }
    if (definition.queue !== undefined) definition.queue.dispatch({ name: `media-conversions:${id}`, run: runAll })
    else await runAll()

    const stored = await rows().where('id', id).firstOrFail()
    return rowOf(stored)
  }

  async function clear(collection: string): Promise<void> {
    for (const item of await get(collection)) await removeItem(item)
  }

  async function removeItem(item: Media): Promise<void> {
    const keys = [item.key, ...Object.values(item.conversions)]
    for (const key of keys) await config.disk.delete(key)
    await rows().where('id', item.id).delete()
  }

  async function get(collection?: string): Promise<readonly Media[]> {
    const { name } = collectionOf(collection)
    const found = await rows().where('model_type', config.model).where('model_id', owner.model_id).where('collection', name).orderBy('order').get()
    return found.map(rowOf)
  }

  return {
    addFromPath: async (path, options = {}) => {
      const info = await stat(path).catch((cause: unknown) => {
        throw mediaError('The file to attach could not be read.', { path: 'local file' }, cause)
      })
      if (!info.isFile()) throw mediaError('The path to attach is not a file.')
      const fileName = path.split(/[\\/]/).pop() ?? 'file'
      const mime = guessMime(fileName)
      const name = options.name ?? fileName.replace(/\.[^.]+$/, '')
      return store(path, mime, info.size, name, options.collection ?? DEFAULT_COLLECTION, options.properties ?? {}, null, fileName)
    },
    addFromUpload: async (upload, options = {}) => {
      const fileName = upload.originalName
      const name = options.name ?? fileName.replace(/\.[^.]+$/, '')
      return store(upload.path, upload.mimeType, upload.size, name, options.collection ?? DEFAULT_COLLECTION, options.properties ?? {}, upload.checksum ?? null, fileName)
    },
    get,
    first: async (collection) => (await get(collection))[0],
    url: (item, conversion) => config.disk.url(conversion === undefined ? item.key : (item.conversions[conversion] ?? missingConversion(conversion))),
    temporaryUrl: (item, seconds, conversion) =>
      config.disk.temporaryUrl(conversion === undefined ? item.key : (item.conversions[conversion] ?? missingConversion(conversion)), seconds),
    delete: removeItem,
    clear,
    reorder: async (collection, ids) => {
      const current = await get(collection)
      const known = new Set(current.map((item) => item.id))
      const unknown = ids.filter((id) => !known.has(id))
      if (unknown.length > 0) throw mediaError('reorder was given ids that are not in the collection.', { ids: unknown })
      const ordered = [...ids, ...current.map((item) => item.id).filter((id) => !ids.includes(id))]
      for (const [index, id] of ordered.entries()) await rows().where('id', id).update({ order: index + 1 })
    },
  }
}

function missingConversion(conversion: string): never {
  throw mediaError(`No conversion named "${conversion}" exists for this media.`, { conversion })
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  mp4: 'video/mp4',
  webm: 'video/webm',
}

/** The MIME type of a file name by its extension, `application/octet-stream` when unknown. The bytes are not read. */
function guessMime(fileName: string): string {
  const ext = fileName.includes('.') ? fileName.split('.').pop()!.toLowerCase() : ''
  return MIME_BY_EXTENSION[ext] ?? 'application/octet-stream'
}
