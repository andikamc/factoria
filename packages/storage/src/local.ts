import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream } from '@factoria-js/support/fs'
import type { Stats } from '@factoria-js/support/fs'
import { chmod, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from '@factoria-js/support/fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { FactoriaError } from '@factoria-js/core'
import type { FileContents, FileStat, ListEntry, ListOptions, LocalDisk, LocalDiskOptions, PutOptions, SetVisibilityOptions } from './contracts.ts'
import { keyUnder, normalizePath } from './paths.ts'

const notFound = (path: string, cause?: unknown): FactoriaError =>
  new FactoriaError('FCT_E105', `File not found: ${path}.`, { meta: { path }, ...(cause === undefined ? {} : { cause }) })

const isMissing = (error: unknown): boolean => typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}

/** Names of the temporary files `write()` creates: `<file>.<uuid>.tmp`. A user's own `notes.tmp` is not one. */
const TEMPORARY_NAME = /\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/

/** File mode of a stored file: 0o644 when public, otherwise the 0o600 default. */
const modeOf = (visibility: 'public' | 'private' | undefined): number => (visibility === 'public' ? 0o644 : 0o600)

/**
 * The disk-relative form of a directory argument: `''` for the root (`''`, `.` or `./`), otherwise the
 * normalised path. The root is handled here so `normalizePath` keeps refusing the empty path.
 */
export function directoryKey(directory: string): string {
  const parts = directory.replaceAll('\\', '/').split('/').filter((part) => part !== '' && part !== '.')
  return parts.length === 0 ? '' : normalizePath(directory)
}

/** A disk backed by a directory. Every path is normalised and must stay inside `root`, symlinks included. */
export function local(options: LocalDiskOptions): LocalDisk {
  const root = resolve(options.root)
  const key = options.signingKey ?? randomBytes(32).toString('hex')
  const visibility = options.visibility ?? (root.split(sep).includes('public') ? 'public' : 'private')

  const sign = (path: string, expires: number): string => createHmac('sha256', key).update(`${path}\n${expires}`).digest('base64url')

  /** The absolute path of a normalised key, refusing one that leaves the root lexically (no I/O). */
  function lexical(clean: string): string {
    const file = resolve(root, clean)
    if (file !== root && !file.startsWith(root + sep)) {
      throw new FactoriaError('FCT_E104', 'Unsafe file path: the path leaves the disk root.', { meta: { reason: 'outside-root' } })
    }
    return file
  }

  /** Absolute location of a normalised path, refusing anything whose real location is outside the root. */
  async function locate(path: string, mustExist: boolean): Promise<{ key: string; file: string }> {
    const clean = normalizePath(path)
    const file = lexical(clean)
    let realRoot: string
    try {
      realRoot = await realpath(root)
    } catch (error) {
      if (!isMissing(error)) throw error
      return { key: clean, file } // nothing exists yet, so no symlink can redirect the write
    }
    // Check the deepest existing ancestor: a symlink anywhere on the way must still land inside the root.
    let probe = file
    for (;;) {
      try {
        const real = await realpath(probe)
        if (real !== realRoot && !real.startsWith(realRoot + sep)) {
          throw new FactoriaError('FCT_E104', 'Unsafe file path: the path leaves the disk root.', { meta: { reason: 'symlink-escape' } })
        }
        break
      } catch (error) {
        if (error instanceof FactoriaError) throw error
        if (!isMissing(error)) throw error
        if (mustExist && probe === file) throw notFound(clean, error)
        const parent = dirname(probe)
        if (parent === probe) break
        probe = parent
      }
    }
    return { key: clean, file }
  }

  /** The located regular file at `path`, with its stats. FCT_E105 when it is missing or not a file. */
  async function existingFile(path: string): Promise<{ file: string; info: Stats }> {
    const { key: clean, file } = await locate(path, true)
    let info: Stats
    try {
      info = await stat(file)
    } catch (error) {
      throw isMissing(error) ? notFound(clean, error) : error
    }
    if (!info.isFile()) throw notFound(clean)
    return { file, info }
  }

  /**
   * Writes beside the target and renames, so a reader never sees half a file and a failed write leaves
   * nothing. When the caller aborts, the copy stops and the temporary file is removed; an abort before
   * the first byte is reported as aborted, not as a storage error.
   */
  async function write(path: string, fill: (temporary: string, signal: AbortSignal | undefined) => Promise<void>, signal: AbortSignal | undefined): Promise<void> {
    const { file } = await locate(path, false)
    await mkdir(dirname(file), { recursive: true })
    const temporary = `${file}.${randomUUID()}.tmp`
    throwIfAborted(signal, path)
    const abortError = new FactoriaError('FCT_E125', `Storage write failed: ${path}: the caller aborted the upload.`, { meta: { key: path, reason: 'aborted' }, cause: signal?.reason })
    try {
      await fill(temporary, signal)
      throwIfAborted(signal, path)
      await rename(temporary, file)
    } catch (error) {
      await rm(temporary, { force: true })
      throw signal?.aborted === true ? abortError : error
    }
  }

  const disk: LocalDisk = {
    root,
    visibility,

    async put(path: string, contents: FileContents, putOptions: PutOptions = {}): Promise<void> {
      const mode = modeOf(putOptions.visibility)
      await write(
        path,
        async (temporary, signal) => {
          if (contents instanceof ReadableStream) {
            await pipeline(Readable.fromWeb(contents as import('node:stream/web').ReadableStream<Uint8Array>), createWriteStream(temporary, { flags: 'wx', mode }), { signal })
          } else {
            throwIfAborted(signal, path)
            await writeFile(temporary, contents, { flag: 'wx', mode })
          }
        },
        putOptions.signal,
      )
    },

    async putFile(path: string, localFilePath: string, putOptions: PutOptions = {}): Promise<void> {
      const info = await stat(localFilePath)
      if (!info.isFile()) throw new FactoriaError('FCT_E105', `Not a file: ${localFilePath}.`, { meta: { path: localFilePath } })
      const mode = modeOf(putOptions.visibility)
      await write(path, (temporary, signal) => pipeline(createReadStream(localFilePath), createWriteStream(temporary, { flags: 'wx', mode }), { signal }), putOptions.signal)
    },

    async get(path: string): Promise<Uint8Array> {
      const { key: clean, file } = await locate(path, true)
      try {
        return new Uint8Array(await readFile(file))
      } catch (error) {
        throw isMissing(error) ? notFound(clean, error) : error
      }
    },

    async stream(path: string): Promise<ReadableStream<Uint8Array>> {
      const { file } = await existingFile(path)
      return Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>
    },

    async exists(path: string): Promise<boolean> {
      const { file } = await locate(path, false)
      try {
        return (await stat(file)).isFile()
      } catch (error) {
        if (isMissing(error)) return false
        throw error
      }
    },

    async delete(path: string): Promise<void> {
      const { file } = await locate(path, false)
      await rm(file, { force: true })
    },

    async copy(from: string, to: string, copyOptions: { readonly visibility?: 'public' | 'private' } = {}): Promise<void> {
      const { file: source } = await existingFile(from)
      const mode = copyOptions.visibility === undefined ? 0o600 : modeOf(copyOptions.visibility)
      await write(to, (temporary, signal) => pipeline(createReadStream(source), createWriteStream(temporary, { flags: 'wx', mode }), { signal }), undefined)
    },

    async move(from: string, to: string, moveOptions: { readonly visibility?: 'public' | 'private' } = {}): Promise<void> {
      const { file: source } = await existingFile(from)
      const { file: target } = await locate(to, false)
      await mkdir(dirname(target), { recursive: true })
      await rename(source, target)
      // A rename keeps the source's mode, so the requested visibility is applied to the target afterwards.
      if (moveOptions.visibility !== undefined) await chmod(target, modeOf(moveOptions.visibility))
    },

    async stat(path: string): Promise<FileStat> {
      const { info } = await existingFile(path)
      return { size: info.size, lastModified: info.mtime }
    },

    async *list(directory: string, listOptions: ListOptions = {}): AsyncGenerator<ListEntry, void, undefined> {
      const dirKey = directoryKey(directory)
      let realRoot: string
      try {
        realRoot = await realpath(root)
      } catch (error) {
        if (isMissing(error)) return // the root does not exist yet, so nothing is listed
        throw error
      }
      const dir = dirKey === '' ? root : (await locate(dirKey, false)).file
      yield* walk(dirKey, dir, realRoot, listOptions.recursive === true)
    },

    async deleteDirectory(directory: string): Promise<void> {
      const dirKey = directoryKey(directory)
      if (dirKey === '') throw new FactoriaError('FCT_E104', 'Refusing to delete the disk root.', { meta: { reason: 'root' } })
      const { file } = await locate(dirKey, false)
      await rm(file, { recursive: true, force: true })
    },

    async makeDirectory(directory: string): Promise<void> {
      const dirKey = directoryKey(directory)
      await mkdir(dirKey === '' ? root : (await locate(dirKey, false)).file, { recursive: true })
    },

    async getVisibility(path: string): Promise<'public' | 'private'> {
      const { info } = await existingFile(path)
      return (info.mode & 0o004) !== 0 ? 'public' : 'private'
    },

    async setVisibility(path: string, value: 'public' | 'private', _options?: SetVisibilityOptions): Promise<void> {
      const { file } = await existingFile(path)
      await chmod(file, modeOf(value))
    },

    path(path: string): string {
      return lexical(normalizePath(path))
    },

    url(path: string): string {
      const clean = normalizePath(path)
      return options.baseUrl === undefined ? clean : `${options.baseUrl.replace(/\/+$/, '')}/${encodePath(clean)}`
    },

    async temporaryUrl(path: string, expiresInSeconds: number): Promise<string> {
      const clean = normalizePath(path)
      const expires = Math.floor(Date.now() / 1000) + Math.max(1, Math.floor(expiresInSeconds))
      return `${disk.url(clean)}?expires=${expires}&signature=${sign(clean, expires)}`
    },

    verifyTemporaryUrl(path: string, expires: number, signature: string): boolean {
      if (!Number.isFinite(expires) || expires < Math.floor(Date.now() / 1000)) return false
      let clean: string
      try {
        clean = normalizePath(path)
      } catch {
        return false
      }
      const expected = Buffer.from(sign(clean, expires))
      const given = Buffer.from(String(signature))
      return expected.length === given.length && timingSafeEqual(expected, given)
    },
  }
  // Only with `baseUrl`: without it `url()` is the bare path, which no URL can be matched against.
  if (options.baseUrl !== undefined) {
    const base = options.baseUrl.replace(/\/+$/, '')
    disk.keyFromUrl = (url: string) => keyUnder(url, base, encodeURIComponent)
  }
  return disk
}

/**
 * Walks `dir`, the located directory of the disk-relative `dirKey`, in name order. Symlinks are never
 * descended into, and a link is listed only when its real target is inside `realRoot`.
 */
async function* walk(dirKey: string, dir: string, realRoot: string, recursive: boolean): AsyncGenerator<ListEntry, void, undefined> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return
    throw error
  }
  for (const entry of entries.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (TEMPORARY_NAME.test(entry.name)) continue // the temporary files of writes in progress
    const path = dirKey === '' ? entry.name : `${dirKey}/${entry.name}`
    const full = join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      let real: string
      let info: Stats
      try {
        real = await realpath(full)
        info = await stat(real)
      } catch (error) {
        if (isMissing(error)) continue // a broken link
        throw error
      }
      if (real !== realRoot && !real.startsWith(realRoot + sep)) continue
      if (info.isFile()) yield { path, type: 'file' }
      else if (info.isDirectory()) yield { path, type: 'directory' }
      continue
    }
    if (entry.isDirectory()) {
      yield { path, type: 'directory' }
      if (recursive) yield* walk(path, full, realRoot, true)
    } else if (entry.isFile()) {
      yield { path, type: 'file' }
    }
  }
}

/** Throws when the write was stopped before a byte could be checked against the caller's signal. */
function throwIfAborted(signal: AbortSignal | undefined, key: string): void {
  if (signal?.aborted === true) {
    throw new FactoriaError('FCT_E125', `Storage write failed: ${key}: the caller aborted the upload.`, { meta: { key, reason: 'aborted' }, cause: signal.reason })
  }
}

/**
 * Computes the lowercase hex digest of a local file-system file by streaming it through `node:crypto`'s
 * `createHash(algorithm)`. `algorithm` defaults to `'sha256'`. Throws FCT_E105 when `path` is not a
 * regular file, or `ENOENT` when it does not exist.
 */
export async function checksumFile(path: string, algorithm: 'sha256' | 'sha512' | 'md5' | (string & {}) = 'sha256'): Promise<string> {
  const hash = createHash(algorithm)
  const info = await stat(path)
  if (!info.isFile()) throw new FactoriaError('FCT_E105', `Not a file: ${path}.`, { meta: { path } })
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
