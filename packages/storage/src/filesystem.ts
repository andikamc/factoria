import { createHash } from 'node:crypto'
import { stat as statPath } from '@factoria-js/support/fs/promises'
import { FactoriaError } from '@factoria-js/core'
import type { Disk, FileContents, Filesystem, ListEntry, ListOptions, LocalDisk, PutOptions, ResponseOptions, S3Disk, SetVisibilityOptions } from './contracts.ts'
import { normalizePath } from './paths.ts'
import { sniffType } from './upload.ts'

/** Bytes read from the start of a file to decide its MIME type. */
const SNIFF_HEAD = 4096

/** MIME type of each extension, used when the stored type and the content do not decide. */
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  tsv: 'text/tab-separated-values; charset=utf-8',
  json: 'application/json',
  html: 'text/html; charset=utf-8',
  xml: 'application/xml',
  zip: 'application/zip',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xls: 'application/vnd.ms-excel',
  doc: 'application/msword',
  ppt: 'application/vnd.ms-powerpoint',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  qt: 'video/quicktime',
  '3gp': 'video/3gpp',
  '3gpp': 'video/3gpp',
  '3g2': 'video/3gpp2',
  '3gpp2': 'video/3gpp2',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  mp3: 'audio/mpeg',
}

/** A sniffed ZIP or OLE container takes the Office type of these extensions (an `.xlsx` is a ZIP). */
const CONTAINER_EXTENSIONS: Readonly<Partial<Record<string, readonly string[]>>> = {
  'application/zip': ['xlsx', 'xlsm', 'docx', 'pptx'],
  'application/x-ole-storage': ['xls', 'doc', 'ppt'],
}

/** The disk's own function for `key`, bound to it, or `undefined` when the disk does not have it. */
function available<T>(target: object, key: string): T | undefined {
  const value: unknown = Reflect.get(target, key)
  return typeof value === 'function' ? (value.bind(target) as T) : undefined
}

/** Like `available`, but FCT_E140 naming the operation when the disk does not have it. */
function required<T>(target: object, key: string): T {
  const value = available<T>(target, key)
  if (value === undefined) throw new FactoriaError('FCT_E140', `The storage disk does not support "${key}".`, { meta: { operation: key } })
  return value
}

function typeOfExtension(extension: string | undefined): string | undefined {
  return extension !== undefined && Object.hasOwn(MIME_BY_EXTENSION, extension) ? MIME_BY_EXTENSION[extension] : undefined
}

function officeType(sniffed: string, extension: string | undefined): string | undefined {
  if (extension === undefined || !Object.hasOwn(CONTAINER_EXTENSIONS, sniffed)) return undefined
  return CONTAINER_EXTENSIONS[sniffed]?.includes(extension) === true ? typeOfExtension(extension) : undefined
}

function extensionOf(path: string): string | undefined {
  const name = path.split('/').pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : undefined
}

/** The first `SNIFF_HEAD` bytes of a file. The stream is cancelled, so the rest is never read. */
async function headOf(disk: Disk, path: string): Promise<Uint8Array> {
  const reader = (await disk.stream(path)).getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (size < SNIFF_HEAD) {
      const next = await reader.read()
      if (next.done) break
      chunks.push(next.value)
      size += next.value.byteLength
    }
  } finally {
    await reader.cancel()
  }
  const head = new Uint8Array(Math.min(size, SNIFF_HEAD))
  let offset = 0
  for (const chunk of chunks) {
    const part = chunk.subarray(0, head.byteLength - offset)
    head.set(part, offset)
    offset += part.byteLength
  }
  return head
}

function joined(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

/** `Content-Disposition` for a download name: an ASCII fallback plus the RFC 5987 `filename*`. */
export function contentDisposition(kind: 'attachment' | 'inline', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  // RFC 5987 attr-char excludes ' ( ) *, which encodeURIComponent leaves as they are.
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/** The MIME type of a path's extension from the built-in table, or `undefined` when the extension is unknown. */
export function mimeTypeOf(path: string): string | undefined {
  return typeOfExtension(extensionOf(path))
}

/** Directory of a disk: the arguments of `scoped()` and `readOnly()` below. */
type Extras = { path?: (path: string) => string; temporaryUploadUrl?: S3Disk['temporaryUploadUrl']; verifyTemporaryUrl?: LocalDisk['verifyTemporaryUrl'] }

/**
 * A disk limited to the directory `prefix`: every path is stored under `prefix/`, so a caller cannot reach
 * anything outside it (`..` is refused by `normalizePath`). Usable in `defineStorageConfig({ disks })`.
 */
export function scoped(disk: Disk, prefix: string): Disk {
  const base = normalizePath(prefix)
  const at = (path: string): string => `${base}/${normalizePath(path)}`
  // A directory argument may be `''` (or `.`): that means the prefix itself.
  const inside = (directory: string): string => (directory.replaceAll('\\', '/').split('/').every((part) => part === '' || part === '.') ? base : at(directory))
  const strip = (path: string): string => path.slice(base.length + 1)

  const wrapper: Disk & Extras = {
    visibility: disk.visibility,
    put: (path: string, contents: FileContents, options?: PutOptions) => disk.put(at(path), contents, options),
    get: (path: string) => disk.get(at(path)),
    stream: (path: string) => disk.stream(at(path)),
    exists: (path: string) => disk.exists(at(path)),
    delete: (path: string) => disk.delete(at(path)),
    url: (path: string) => disk.url(at(path)),
    temporaryUrl: (path: string, expiresInSeconds: number) => disk.temporaryUrl(at(path), expiresInSeconds),
  }

  const putFile = available<NonNullable<Disk['putFile']>>(disk, 'putFile')
  if (putFile) wrapper.putFile = (path, localFilePath, options) => putFile(at(path), localFilePath, options)
  const copy = available<NonNullable<Disk['copy']>>(disk, 'copy')
  if (copy) wrapper.copy = (from, to, options) => copy(at(from), at(to), options)
  const move = available<NonNullable<Disk['move']>>(disk, 'move')
  if (move) wrapper.move = (from, to, options) => move(at(from), at(to), options)
  const stat = available<NonNullable<Disk['stat']>>(disk, 'stat')
  if (stat) wrapper.stat = (path) => stat(at(path))
  const list = available<NonNullable<Disk['list']>>(disk, 'list')
  if (list) {
    wrapper.list = async function* (directory: string, options?: ListOptions): AsyncGenerator<ListEntry, void, undefined> {
      for await (const entry of list(inside(directory), options)) yield { path: strip(entry.path), type: entry.type }
    }
  }
  const deleteDirectory = available<NonNullable<Disk['deleteDirectory']>>(disk, 'deleteDirectory')
  if (deleteDirectory) {
    wrapper.deleteDirectory = (directory) => {
      const target = inside(directory)
      // The prefix is this disk's root: deleting it would remove everything scoped to it.
      if (target === base) throw new FactoriaError('FCT_E104', 'Refusing to delete the disk root.', { meta: { reason: 'root' } })
      return deleteDirectory(target)
    }
  }
  const makeDirectory = available<NonNullable<Disk['makeDirectory']>>(disk, 'makeDirectory')
  if (makeDirectory) wrapper.makeDirectory = (directory) => makeDirectory(inside(directory))
  const getVisibility = available<NonNullable<Disk['getVisibility']>>(disk, 'getVisibility')
  if (getVisibility) wrapper.getVisibility = (path) => getVisibility(at(path))
  const setVisibility = available<NonNullable<Disk['setVisibility']>>(disk, 'setVisibility')
  if (setVisibility) wrapper.setVisibility = (path, value, options) => setVisibility(at(path), value, options)
  const temporaryUploadUrl = available<S3Disk['temporaryUploadUrl']>(disk, 'temporaryUploadUrl')
  if (temporaryUploadUrl) wrapper.temporaryUploadUrl = (path, expiresInSeconds, options) => temporaryUploadUrl(at(path), expiresInSeconds, options)
  const pathOf = available<LocalDisk['path']>(disk, 'path')
  if (pathOf) wrapper.path = (key) => pathOf(at(key))
  const verifyTemporaryUrl = available<LocalDisk['verifyTemporaryUrl']>(disk, 'verifyTemporaryUrl')
  if (verifyTemporaryUrl) {
    wrapper.verifyTemporaryUrl = (path, expires, signature) => {
      try {
        return verifyTemporaryUrl(at(path), expires, signature)
      } catch {
        return false
      }
    }
  }
  const keyFromUrl = available<NonNullable<Disk['keyFromUrl']>>(disk, 'keyFromUrl')
  if (keyFromUrl) {
    wrapper.keyFromUrl = (url) => {
      const key = keyFromUrl(url)
      return key !== undefined && key.startsWith(`${base}/`) ? strip(key) : undefined
    }
  }
  return wrapper
}

/**
 * A disk that refuses every change with FCT_E139 (`meta.operation` names the call). Reads delegate to the
 * wrapped disk. Usable in `defineStorageConfig({ disks })`.
 */
export function readOnly(disk: Disk): Disk {
  const wrapper: Disk & Extras = {
    visibility: disk.visibility,
    put: async (): Promise<void> => refuse('put'),
    get: (path: string) => disk.get(path),
    stream: (path: string) => disk.stream(path),
    exists: (path: string) => disk.exists(path),
    delete: async (): Promise<void> => refuse('delete'),
    url: (path: string) => disk.url(path),
    temporaryUrl: (path: string, expiresInSeconds: number) => disk.temporaryUrl(path, expiresInSeconds),
    putFile: async (): Promise<void> => refuse('putFile'),
    copy: async (): Promise<void> => refuse('copy'),
    move: async (): Promise<void> => refuse('move'),
    makeDirectory: async (): Promise<void> => refuse('makeDirectory'),
    deleteDirectory: async (): Promise<void> => refuse('deleteDirectory'),
    setVisibility: async (): Promise<void> => refuse('setVisibility'),
    temporaryUploadUrl: async () => refuse('temporaryUploadUrl'),
  }

  const stat = available<NonNullable<Disk['stat']>>(disk, 'stat')
  if (stat) wrapper.stat = (path) => stat(path)
  const list = available<NonNullable<Disk['list']>>(disk, 'list')
  if (list) wrapper.list = (directory, options) => list(directory, options)
  const getVisibility = available<NonNullable<Disk['getVisibility']>>(disk, 'getVisibility')
  if (getVisibility) wrapper.getVisibility = (path) => getVisibility(path)
  const keyFromUrl = available<NonNullable<Disk['keyFromUrl']>>(disk, 'keyFromUrl')
  if (keyFromUrl) wrapper.keyFromUrl = (url) => keyFromUrl(url)
  const verifyTemporaryUrl = available<LocalDisk['verifyTemporaryUrl']>(disk, 'verifyTemporaryUrl')
  if (verifyTemporaryUrl) wrapper.verifyTemporaryUrl = (path, expires, signature) => verifyTemporaryUrl(path, expires, signature)
  const pathOf = available<LocalDisk['path']>(disk, 'path')
  if (pathOf) wrapper.path = (key) => pathOf(key)
  return wrapper
}

/**
 * A disk that refuses to make a file public (FCT_E104, `meta.reason` `visibility`) unless its path is one of
 * `publicPrefixes` or lies inside one. Writes that are private and every read pass through. Usable in
 * `defineStorageConfig({ disks })`.
 *
 * It guards explicit requests only: `visibility: 'public'` on `put`, `putFile`, `copy` and `move`, and
 * `setVisibility(path, 'public')`. A disk whose DEFAULT visibility is public is not changed by this wrapper.
 */
export function restrictVisibility(disk: Disk, options: { readonly publicPrefixes: readonly string[] }): Disk {
  const prefixes = options.publicPrefixes.map((prefix) => normalizePath(prefix))
  const guard = (path: string, visibility: 'public' | 'private' | undefined): void => {
    if (visibility !== 'public') return
    const clean = normalizePath(path)
    if (prefixes.some((prefix) => clean === prefix || clean.startsWith(`${prefix}/`))) return
    throw new FactoriaError('FCT_E104', 'Refusing to make the file public: its path is outside the public prefixes.', { meta: { reason: 'visibility', path: clean } })
  }

  const wrapper: Disk & Extras = {
    visibility: disk.visibility,
    put: async (path, contents, putOptions) => {
      guard(path, putOptions?.visibility)
      return disk.put(path, contents, putOptions)
    },
    get: (path) => disk.get(path),
    stream: (path) => disk.stream(path),
    exists: (path) => disk.exists(path),
    delete: (path) => disk.delete(path),
    url: (path) => disk.url(path),
    temporaryUrl: (path, expiresInSeconds) => disk.temporaryUrl(path, expiresInSeconds),
  }

  const putFile = available<NonNullable<Disk['putFile']>>(disk, 'putFile')
  if (putFile) {
    wrapper.putFile = async (path, localFilePath, putOptions) => {
      guard(path, putOptions?.visibility)
      return putFile(path, localFilePath, putOptions)
    }
  }
  const copy = available<NonNullable<Disk['copy']>>(disk, 'copy')
  if (copy) {
    wrapper.copy = async (from, to, copyOptions) => {
      guard(to, copyOptions?.visibility)
      return copy(from, to, copyOptions)
    }
  }
  const move = available<NonNullable<Disk['move']>>(disk, 'move')
  if (move) {
    wrapper.move = async (from, to, moveOptions) => {
      guard(to, moveOptions?.visibility)
      return move(from, to, moveOptions)
    }
  }
  const setVisibility = available<NonNullable<Disk['setVisibility']>>(disk, 'setVisibility')
  if (setVisibility) {
    wrapper.setVisibility = async (path, value, setOptions?: SetVisibilityOptions) => {
      guard(path, value)
      return setVisibility(path, value, setOptions)
    }
  }
  const stat = available<NonNullable<Disk['stat']>>(disk, 'stat')
  if (stat) wrapper.stat = (path) => stat(path)
  const list = available<NonNullable<Disk['list']>>(disk, 'list')
  if (list) wrapper.list = (directory, listOptions) => list(directory, listOptions)
  const getVisibility = available<NonNullable<Disk['getVisibility']>>(disk, 'getVisibility')
  if (getVisibility) wrapper.getVisibility = (path) => getVisibility(path)
  const keyFromUrl = available<NonNullable<Disk['keyFromUrl']>>(disk, 'keyFromUrl')
  if (keyFromUrl) wrapper.keyFromUrl = (url) => keyFromUrl(url)
  const verifyTemporaryUrl = available<LocalDisk['verifyTemporaryUrl']>(disk, 'verifyTemporaryUrl')
  if (verifyTemporaryUrl) wrapper.verifyTemporaryUrl = (path, expires, signature) => verifyTemporaryUrl(path, expires, signature)
  const deleteDirectory = available<NonNullable<Disk['deleteDirectory']>>(disk, 'deleteDirectory')
  if (deleteDirectory) wrapper.deleteDirectory = (directory) => deleteDirectory(directory)
  const makeDirectory = available<NonNullable<Disk['makeDirectory']>>(disk, 'makeDirectory')
  if (makeDirectory) wrapper.makeDirectory = (directory) => makeDirectory(directory)
  const temporaryUploadUrl = available<S3Disk['temporaryUploadUrl']>(disk, 'temporaryUploadUrl')
  if (temporaryUploadUrl) wrapper.temporaryUploadUrl = (path, expiresInSeconds, uploadOptions) => temporaryUploadUrl(path, expiresInSeconds, uploadOptions)
  const pathOf = available<LocalDisk['path']>(disk, 'path')
  if (pathOf) wrapper.path = (key) => pathOf(key)
  return wrapper
}

/** Refuses a write on a read-only disk with FCT_E139, naming the operation. */
function refuse(operation: string): never {
  throw new FactoriaError('FCT_E139', 'The disk is read-only.', { meta: { operation } })
}

/** The `[name, value]` pairs of a `HeadersInit`, so each value can be checked before a `Headers` is built. */
function headerPairs(init: ConstructorParameters<typeof Headers>[0]): [string, string | undefined][] {
  if (init === undefined) return []
  if (init instanceof Headers) return [...init.entries()]
  if (Array.isArray(init)) return init.map(([name, value]) => [name, value] as [string, string])
  return Object.entries(init)
}

/** The bytes of a string (UTF-8) or of a byte array, unchanged. */
function bytesOf(data: string | Uint8Array): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data
}

/** Wraps any `Disk` with the Laravel `Storage` method set. Delegates every member to the disk. */
export function filesystem(disk: Disk): Filesystem {
  const statOf = (path: string) => required<NonNullable<Disk['stat']>>(disk, 'stat')(path)

  const copyFile = async (from: string, to: string, options: { readonly visibility?: 'public' | 'private' } = {}): Promise<void> => {
    const native = available<NonNullable<Disk['copy']>>(disk, 'copy')
    if (native) {
      await native(from, to, options)
      return
    }
    await disk.put(to, await disk.stream(from), options)
  }

  const moveFile = async (from: string, to: string, options: { readonly visibility?: 'public' | 'private' } = {}): Promise<void> => {
    const native = available<NonNullable<Disk['move']>>(disk, 'move')
    if (native) {
      await native(from, to, options)
      return
    }
    await copyFile(from, to, options)
    await disk.delete(from)
  }

  const mimeOf = async (path: string): Promise<string> => {
    const clean = normalizePath(path)
    const stat = available<NonNullable<Disk['stat']>>(disk, 'stat')
    if (stat) {
      const contentType = (await stat(clean)).contentType
      if (contentType !== undefined) return contentType
    }
    const extension = extensionOf(clean)
    const sniffed = sniffType(await headOf(disk, clean))
    if (sniffed !== undefined) return officeType(sniffed, extension) ?? sniffed
    return typeOfExtension(extension) ?? 'application/octet-stream'
  }

  /** Paths of the entries of `type` the disk lists under `directory`. */
  const entries = async (directory: string, type: ListEntry['type'], recursive: boolean): Promise<string[]> => {
    const list = required<NonNullable<Disk['list']>>(disk, 'list')
    const found: string[] = []
    for await (const entry of list(directory, { recursive })) {
      if (entry.type === type) found.push(entry.path)
    }
    return found
  }

  const directoryExists = async (directory: string): Promise<boolean> => {
    const pathOf = available<LocalDisk['path']>(disk, 'path')
    const segments = directory.replaceAll('\\', '/').split('/').filter((part) => part !== '' && part !== '.')
    const root = (disk as Partial<LocalDisk>).root
    // A local disk: the directory itself on the file system, so an empty directory counts.
    const location = pathOf && segments.length > 0 ? pathOf(directory) : pathOf && typeof root === 'string' ? root : undefined
    if (location !== undefined) {
      try {
        return (await statPath(location)).isDirectory()
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false
        throw error
      }
    }
    // Any other disk: the directory exists when at least one entry is stored under it.
    const iterator = required<NonNullable<Disk['list']>>(disk, 'list')(directory)[Symbol.asyncIterator]()
    try {
      return (await iterator.next()).done !== true
    } finally {
      await iterator.return?.()
    }
  }

  const existing = async (path: string): Promise<Uint8Array> => ((await disk.exists(path)) ? disk.get(path) : new Uint8Array())

  const target: Filesystem = {
    visibility: disk.visibility,
    put: (path, contents, options) => disk.put(path, contents, options),
    get: (path) => disk.get(path),
    stream: (path) => disk.stream(path),
    exists: (path) => disk.exists(path),
    url: (path) => disk.url(path),
    temporaryUrl: (path, expiresInSeconds) => disk.temporaryUrl(path, expiresInSeconds),

    async delete(paths: string | readonly string[]): Promise<void> {
      for (const path of typeof paths === 'string' ? [paths] : paths) await disk.delete(path)
    },

    missing: async (path) => !(await disk.exists(path)),
    async text(path) {
      return new TextDecoder().decode(await disk.get(path))
    },
    async json<T = unknown>(path: string): Promise<T> {
      const text = new TextDecoder().decode(await disk.get(path))
      try {
        return JSON.parse(text) as T
      } catch (error) {
        throw new Error(`The file ${path} is not valid JSON.`, { cause: error })
      }
    },

    copy: copyFile,
    move: moveFile,
    size: async (path) => (await statOf(path)).size,
    lastModified: async (path) => (await statOf(path)).lastModified,
    mimeType: mimeOf,

    async checksum(path: string, algorithm: 'sha256' | 'md5' = 'sha256'): Promise<string> {
      const hash = createHash(algorithm)
      const reader = (await disk.stream(path)).getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        hash.update(next.value)
      }
      return hash.digest('hex')
    },

    async prepend(path: string, data: string | Uint8Array): Promise<void> {
      await disk.put(path, joined(bytesOf(data), await existing(path)))
    },
    async append(path: string, data: string | Uint8Array): Promise<void> {
      await disk.put(path, joined(await existing(path), bytesOf(data)))
    },

    files: (directory = '') => entries(directory, 'file', false),
    allFiles: (directory = '') => entries(directory, 'file', true),
    directories: (directory = '') => entries(directory, 'directory', false),
    allDirectories: (directory = '') => entries(directory, 'directory', true),
    directoryExists,

    makeDirectory: async (directory) => required<NonNullable<Disk['makeDirectory']>>(disk, 'makeDirectory')(directory),
    deleteDirectory: async (directory) => required<NonNullable<Disk['deleteDirectory']>>(disk, 'deleteDirectory')(directory),
    getVisibility: async (path) => required<NonNullable<Disk['getVisibility']>>(disk, 'getVisibility')(path),
    setVisibility: async (path, value, options) => required<NonNullable<Disk['setVisibility']>>(disk, 'setVisibility')(path, value, options),
    temporaryUploadUrl: async (path, expiresInSeconds, options) => required<S3Disk['temporaryUploadUrl']>(disk, 'temporaryUploadUrl')(path, expiresInSeconds, options),
    path: (path) => required<LocalDisk['path']>(disk, 'path')(path),

    async download(path: string, name?: string, responseOptions?: ResponseOptions): Promise<Response> {
      return respond(path, 'attachment', name, responseOptions)
    },
    async response(path: string, name?: string, responseOptions?: ResponseOptions): Promise<Response> {
      return respond(path, 'inline', name, responseOptions)
    },

    scoped: (prefix) => filesystem(scoped(disk, prefix)),
    readOnly: () => filesystem(readOnly(disk)),
  }

  const respond = async (path: string, kind: 'attachment' | 'inline', name: string | undefined, responseOptions: ResponseOptions = {}): Promise<Response> => {
    const clean = normalizePath(path)
    const filename = name ?? clean.split('/').pop() ?? clean
    if (/[\r\n\0]/.test(filename)) throw new FactoriaError('FCT_E104', 'Unsafe download name.', { meta: { reason: 'header' } })
    // Checked before `new Headers(...)`, which would throw a plain TypeError on a line break instead of FCT_E104.
    const checked: [string, string | undefined][] = [
      ['contentType', responseOptions.contentType],
      ['cacheControl', responseOptions.cacheControl],
      ...headerPairs(responseOptions.headers),
    ]
    for (const [option, value] of checked) {
      // oxlint-disable-next-line no-control-regex
      if (value !== undefined && /[\r\n\0]/.test(value)) throw new FactoriaError('FCT_E104', `Unsafe ${option}: it contains a line break.`, { meta: { reason: 'header', option } })
    }
    const headers = new Headers(responseOptions.headers)
    // Set after the caller's headers, so they cannot override the framework's own headers.
    headers.set('content-type', responseOptions.contentType ?? (await mimeOf(clean)))
    headers.set('content-disposition', contentDisposition(kind, filename))
    headers.set('x-content-type-options', 'nosniff')
    if (responseOptions.sandbox === true) {
      headers.set('content-security-policy', "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
    }
    if (responseOptions.cacheControl !== undefined) headers.set('cache-control', responseOptions.cacheControl)
    // Stat before opening the stream: if it throws, no stream is left unconsumed.
    if (available<NonNullable<Disk['stat']>>(disk, 'stat')) headers.set('content-length', String((await statOf(clean)).size))
    const body = await disk.stream(clean)
    return new Response(body, { status: 200, headers })
  }

  const putFile = available<NonNullable<Disk['putFile']>>(disk, 'putFile')
  if (putFile) target.putFile = (path, localFilePath, options) => putFile(path, localFilePath, options)
  const stat = available<NonNullable<Disk['stat']>>(disk, 'stat')
  if (stat) target.stat = (path) => stat(path)
  const list = available<NonNullable<Disk['list']>>(disk, 'list')
  if (list) target.list = (directory, options) => list(directory, options)
  const keyFromUrl = available<NonNullable<Disk['keyFromUrl']>>(disk, 'keyFromUrl')
  if (keyFromUrl) target.keyFromUrl = (url) => keyFromUrl(url)
  const verifyTemporaryUrl = available<LocalDisk['verifyTemporaryUrl']>(disk, 'verifyTemporaryUrl')
  if (verifyTemporaryUrl) target.verifyTemporaryUrl = (path, expires, signature) => verifyTemporaryUrl(path, expires, signature)
  return target
}
