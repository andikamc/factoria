/**
 * Content-hash build cache: each compiled output is stored once as a blob named by its sha256, and an index maps a
 * cache key to the blobs of its outputs. An entry is reused only while its input hash matches and every blob exists.
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { ensureDirSync, pathExistsSync, readdirSync, readTextFileSync, removeSync, writeFileAtomicSync } from '@factoria-js/support/fs'

const INDEX_FILE = 'compiler-cache.json'
const BLOB_DIR = 'blobs'
const INDEX_VERSION = 1

/** A cache hit: the input hash it was stored under, the output texts by name, and the metadata saved with them. */
export interface CacheEntry<TMeta = unknown> {
  readonly inputHash: string
  readonly outputs: Readonly<Record<string, string>>
  readonly meta: TMeta
}

interface StoredEntry {
  readonly inputHash: string
  readonly blobs: Readonly<Record<string, string>>
  readonly meta: unknown
}

interface StoredIndex {
  readonly version: typeof INDEX_VERSION
  readonly entries: Readonly<Record<string, StoredEntry>>
}

/** sha256 hex digest of the parts, each followed by a NUL so `['ab', 'c']` and `['a', 'bc']` differ. */
export function hashParts(...parts: readonly string[]): string {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part).update('\0')
  return hash.digest('hex')
}

/** Reads the index; a missing, unreadable or unexpected file starts an empty cache. */
function readIndex(path: string): Map<string, StoredEntry> {
  const entries = new Map<string, StoredEntry>()
  if (!pathExistsSync(path)) return entries
  let parsed: unknown
  try {
    parsed = JSON.parse(readTextFileSync(path))
  } catch {
    return entries
  }
  if (typeof parsed !== 'object' || parsed === null) return entries
  const index = parsed as Partial<StoredIndex>
  if (index.version !== INDEX_VERSION || typeof index.entries !== 'object' || index.entries === null) return entries
  for (const [key, entry] of Object.entries(index.entries)) {
    if (typeof entry?.inputHash === 'string' && typeof entry.blobs === 'object' && entry.blobs !== null) entries.set(key, entry)
  }
  return entries
}

/** The on-disk build cache under one directory: an index of entries plus the blob files they point at. */
export class BuildCache {
  readonly #dir: string
  readonly #blobDir: string
  readonly #indexPath: string
  readonly #entries: Map<string, StoredEntry>

  constructor(dir: string) {
    this.#dir = dir
    this.#blobDir = join(dir, BLOB_DIR)
    this.#indexPath = join(dir, INDEX_FILE)
    this.#entries = readIndex(this.#indexPath)
  }

  get dir(): string {
    return this.#dir
  }

  /** The entry for `key` when its input hash matches and every blob it names is on disk; otherwise `undefined`. */
  get<TMeta = unknown>(key: string, inputHash: string): CacheEntry<TMeta> | undefined {
    const entry = this.#entries.get(key)
    if (entry === undefined || entry.inputHash !== inputHash) return undefined
    const outputs: Record<string, string> = {}
    for (const [name, blob] of Object.entries(entry.blobs)) {
      const path = join(this.#blobDir, blob)
      if (!pathExistsSync(path)) return undefined
      outputs[name] = readTextFileSync(path)
    }
    return { inputHash, outputs, meta: entry.meta as TMeta }
  }

  /** Stores the outputs of `key`. Each output is a blob named by its sha256, written only when it is not already there. */
  set<TMeta = unknown>(key: string, inputHash: string, outputs: Readonly<Record<string, string>>, meta: TMeta): void {
    const blobs: Record<string, string> = {}
    ensureDirSync(this.#blobDir)
    for (const [name, text] of Object.entries(outputs)) {
      const blob = hashParts(text)
      const path = join(this.#blobDir, blob)
      if (!pathExistsSync(path)) writeFileAtomicSync(path, text)
      blobs[name] = blob
    }
    this.#entries.set(key, { inputHash, blobs, meta })
  }

  /** Drops entries whose key is not in `activeKeys`, rewrites the index atomically and removes unreferenced blobs. */
  commit(activeKeys: ReadonlySet<string>): void {
    for (const key of this.#entries.keys()) {
      if (!activeKeys.has(key)) this.#entries.delete(key)
    }
    const referenced = new Set<string>()
    for (const entry of this.#entries.values()) {
      for (const blob of Object.values(entry.blobs)) referenced.add(blob)
    }
    ensureDirSync(this.#dir)
    const index: StoredIndex = { version: INDEX_VERSION, entries: Object.fromEntries(this.#entries) }
    writeFileAtomicSync(this.#indexPath, JSON.stringify(index))
    if (pathExistsSync(this.#blobDir)) {
      for (const name of readdirSync(this.#blobDir)) {
        if (!referenced.has(name)) removeSync(join(this.#blobDir, name))
      }
    }
  }
}
