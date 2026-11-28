/**
 * File registry: one row per stored file (disk, path, owner, kind, mime, size, checksum, meta), so an app can
 * list and look up its uploads. Published as `@factoria-js/storage/registry`, not from the main entry, so the main
 * entry never loads `@factoria-js/database`. The database is an optional peer, needed only by this subpath.
 */
import { randomUUID } from 'node:crypto'
import type { Database, DbValue, Migration, MigrationContext, Row } from '@factoria-js/database'

/** One row of the file registry: where a stored file lives, who owns it and what it is. */
export interface FileRecord {
  readonly id: string
  readonly disk: string
  readonly path: string
  readonly owner: string | null
  readonly kind: string | null
  readonly mime: string | null
  readonly size: number
  readonly checksum: string | null
  readonly meta: Readonly<Record<string, unknown>> | null
  readonly createdAt: Temporal.Instant
}

/** The fields of a stored upload that the registry keeps, as `storeUpload` reports them. */
export interface FileRegistryInput {
  /** Caller-chosen id (non-empty, at most 64 characters). Defaults to a new UUID. */
  readonly id?: string
  /** Creation timestamp. Defaults to `Temporal.Now.instant()`. */
  readonly createdAt?: Temporal.Instant
  readonly disk: string
  readonly path: string
  readonly size: number
  readonly mimeType?: string
  readonly checksum?: string
  readonly owner?: string
  readonly kind?: string
  readonly meta?: Readonly<Record<string, unknown>>
}

/** Filters and paging limit for {@link FileRegistry.findDuplicates}. */
export interface FindDuplicatesOptions {
  /** Only consider files belonging to this owner. */
  readonly owner?: string
  /** Only consider files of this kind. */
  readonly kind?: string
  /** Only consider files created at or after this instant. */
  readonly since?: Temporal.Instant
  /** Only consider files created at or before this instant. */
  readonly until?: Temporal.Instant
  /** Maximum number of duplicate groups to return (1 to 500, default 50). */
  readonly limit?: number
}

export interface FileRegistryOptions {
  /** Resolved on each call, so the registry can be defined before the database is ready. */
  readonly database: () => Database
  /** Defaults to `files`. */
  readonly table?: string
}

export interface FileRegistry {
  /** Inserts a row (with a caller-chosen `id` or a new UUID) and returns it. */
  record(input: FileRegistryInput): Promise<FileRecord>
  find(id: string): Promise<FileRecord | undefined>
  findByPath(disk: string, path: string): Promise<FileRecord | undefined>
  /** `undefined` when the file belongs to another owner. Answer 404 for it, not 403, so the id does not leak. */
  findOwned(id: string, owner: string): Promise<FileRecord | undefined>
  /**
   * Newest first, 50 by default (at most 500). Pass `before` as the `createdAt` and `id` of the last row of the
   * previous page; `id` breaks ties between rows with the same timestamp.
   */
  list(owner: string, options?: { readonly limit?: number; readonly before?: { readonly createdAt: Temporal.Instant; readonly id: string } }): Promise<readonly FileRecord[]>
  /**
   * Groups of records that share a non-null `checksum` within the given filters (oldest first within each group).
   * At most `limit` groups (default 50, max 500).
   */
  findDuplicates(options?: FindDuplicatesOptions): Promise<readonly (readonly FileRecord[])[]>
  /** Removes the row only. The file itself is removed from its disk separately. Resolves `true` when a row was removed. */
  delete(id: string): Promise<boolean>
}

const DEFAULT_TABLE = 'files'
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500

/** DDL for the registry table and its indexes, through the schema builder so every engine gets its own types. */
export function fileRegistryMigration(table: string = DEFAULT_TABLE): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema }: MigrationContext) => {
      schema
        .createTable(table, (t) => {
          t.string('id', 36).primary()
          t.string('disk', 64)
          t.string('path', 1024)
          t.string('owner', 191).nullable()
          t.string('kind', 64).nullable()
          t.string('mime', 127).nullable()
          t.bigInteger('size')
          t.string('checksum', 64).nullable()
          t.json('meta').nullable()
          t.timestamptz('created_at')
        })
        .createIndex(table, ['owner', 'created_at'], { name: `${table}_owner_created_at` })
        .createIndex(table, ['disk', 'path'], { name: `${table}_disk_path`, unique: true })
    },
    down: ({ schema }: MigrationContext) => {
      schema.dropTable(table)
    },
  })
}

/** DDL for a non-unique index on `checksum`, accelerating `findDuplicates()` on existing `files` tables. */
export function fileRegistryChecksumIndexMigration(table: string = DEFAULT_TABLE): Migration {
  const indexName = `${table}_checksum`
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema }: MigrationContext) => {
      schema.createIndex(table, ['checksum'], { name: indexName })
    },
    down: ({ schema }: MigrationContext) => {
      schema.dropIndex(table, indexName)
    },
  })
}

/** Builds a file registry over the database the options name. Needs `fileRegistryMigration()` to have run. */
export function defineFileRegistry(options: FileRegistryOptions): FileRegistry {
  const table = options.table ?? DEFAULT_TABLE
  const files = () => options.database().from(table)

  return {
    async record(input) {
      if (input.id !== undefined) {
        if (typeof input.id !== 'string' || input.id.trim().length === 0 || input.id.length > 64) {
          throw new RangeError('record: id must be a non-empty string of at most 64 characters.')
        }
      }
      if (input.createdAt !== undefined && !(input.createdAt instanceof Temporal.Instant)) {
        throw new TypeError('record: createdAt must be a Temporal.Instant.')
      }
      const record: FileRecord = {
        id: input.id ?? randomUUID(),
        disk: input.disk,
        path: input.path,
        owner: input.owner ?? null,
        kind: input.kind ?? null,
        mime: input.mimeType ?? null,
        size: input.size,
        checksum: input.checksum ?? null,
        meta: input.meta ?? null,
        createdAt: input.createdAt ?? Temporal.Now.instant(),
      }
      await files().insert({
        id: record.id,
        disk: record.disk,
        path: record.path,
        owner: record.owner,
        kind: record.kind,
        mime: record.mime,
        size: record.size,
        checksum: record.checksum,
        meta: record.meta === null ? null : JSON.stringify(record.meta),
        created_at: record.createdAt,
      })
      return record
    },

    async find(id) {
      const row = await files().where('id', id).first()
      return row === undefined ? undefined : toRecord(row)
    },

    async findByPath(disk, path) {
      const row = await files().where('disk', disk).where('path', path).first()
      return row === undefined ? undefined : toRecord(row)
    },

    async findOwned(id, owner) {
      const row = await files().where('id', id).where('owner', owner).first()
      return row === undefined ? undefined : toRecord(row)
    },

    async list(owner, listOptions = {}) {
      const limit = listOptions.limit ?? DEFAULT_LIMIT
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        throw new RangeError(`list: limit must be an integer from 1 to ${MAX_LIMIT}.`)
      }
      let query = files().where('owner', owner).orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit)
      const before = listOptions.before
      if (before !== undefined) {
        query = query.whereRaw('(created_at < ? OR (created_at = ? AND id < ?))', [before.createdAt, before.createdAt, before.id])
      }
      return (await query.get()).map(toRecord)
    },

    async findDuplicates(findOptions = {}) {
      const limit = findOptions.limit ?? DEFAULT_LIMIT
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        throw new RangeError(`findDuplicates: limit must be an integer from 1 to ${MAX_LIMIT}.`)
      }
      const db = options.database()
      const q = (name: string): string => db.dialect.quoteIdentifier(name)
      const filtered = (base: ReturnType<typeof files>) => {
        let query = base.whereNotNull('checksum')
        if (findOptions.owner !== undefined) query = query.where('owner', findOptions.owner)
        if (findOptions.kind !== undefined) query = query.where('kind', findOptions.kind)
        if (findOptions.since !== undefined) query = query.where('created_at', '>=', findOptions.since)
        if (findOptions.until !== undefined) query = query.where('created_at', '<=', findOptions.until)
        return query
      }
      const grouped = filtered(files().select('checksum').groupBy('checksum').orderBy('checksum', 'asc').limit(limit))
      const compiled = grouped.toSQL()
      const groupClause = ` group by ${q('checksum')}`
      const sql = compiled.sql.replace(groupClause, `${groupClause} having count(*) > 1`)
      const checksumRows = (await db.rawQuery(sql, compiled.bindings)).rows
      const checksums = checksumRows.map((row) => String(row.checksum))
      if (checksums.length === 0) return []

      const rows = await filtered(files().whereIn('checksum', checksums).orderBy('created_at', 'asc').orderBy('id', 'asc')).get()
      const groups = new Map<string, FileRecord[]>()
      for (const checksum of checksums) groups.set(checksum, [])
      for (const row of rows) {
        const record = toRecord(row)
        if (record.checksum !== null) groups.get(record.checksum)?.push(record)
      }
      return [...groups.values()].filter((group) => group.length > 1)
    },

    async delete(id) {
      return (await files().where('id', id).delete()) > 0
    },
  }
}

function toRecord(row: Row): FileRecord {
  const cell = (name: string): DbValue => row[name] ?? null
  return {
    id: String(cell('id')),
    disk: String(cell('disk')),
    path: String(cell('path')),
    owner: nullableText(cell('owner')),
    kind: nullableText(cell('kind')),
    mime: nullableText(cell('mime')),
    size: Number(cell('size')),
    checksum: nullableText(cell('checksum')),
    meta: parseMeta(cell('meta')),
    createdAt: instant(cell('created_at')),
  }
}

function nullableText(value: DbValue): string | null {
  return value === null ? null : String(value)
}

/** `json` columns come back as text on SQLite and already parsed on PostgreSQL and MySQL. */
function parseMeta(value: DbValue): Readonly<Record<string, unknown>> | null {
  if (value === null) return null
  return (typeof value === 'string' ? JSON.parse(value) : value) as Readonly<Record<string, unknown>>
}

function instant(value: DbValue): Temporal.Instant {
  return value instanceof Temporal.Instant ? value : Temporal.Instant.from(String(value))
}
