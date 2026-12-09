import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from '@factoria-js/support/fs'
import { mkdir, open, readFile, readdir, rename, rm, stat, truncate, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { Router } from '@factoria-js/http'
import type { TusOptions, TusRoutes, TusUpload } from './contracts.ts'
import { normalizePath } from './paths.ts'
import { sniffType } from './upload.ts'

const TUS_VERSION = '1.0.0'
const TUS_EXTENSION = 'creation,creation-with-upload,expiration,termination,checksum'
const CHECKSUM_ALGORITHMS = ['sha1', 'sha256', 'md5'] as const
type ChecksumAlgorithm = (typeof CHECKSUM_ALGORITHMS)[number]
const DEFAULT_EXPIRE_MS = 24 * 60 * 60 * 1000
const PATCH_TYPE = 'application/offset+octet-stream'
/** Upload ids are 128 random bits in base64url, so 22 characters from this alphabet. Anything else is not an upload. */
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const CHECKSUM_HEADER = /^(sha1|sha256|md5) ([A-Za-z0-9+/]+={0,2})$/
const KEY_PATTERN = /^[\x21-\x7e]+$/
/** The first bytes of the upload used to sniff its type on completion. */
const SNIFF_BYTES = 64 * 1024
const EXPOSED_HEADERS = 'Upload-Offset, Location, Upload-Length, Upload-Defer-Length, Upload-Metadata, Upload-Expires, Tus-Version, Tus-Resumable, Tus-Max-Size, Tus-Extension, Tus-Checksum-Algorithm'

/** The request fields the tus handlers read. */
type TusContext = Pick<HttpContext, 'request' | 'url' | 'requestId'>

/** The state kept in each upload's JSON sidecar. Written atomically, so a crash never leaves half a file. */
interface UploadState {
  readonly id: string
  /** Declared total size, or `null` while `Upload-Defer-Length: 1` is pending. */
  length: number | null
  offset: number
  readonly metadata: Record<string, string>
  expiresAt: number
}

interface Checksum {
  readonly algorithm: ChecksumAlgorithm
  readonly digest: string
}

/** The upload id is the last path segment of the request URL. It is validated by `dirOf` before any file is touched. */
function idOf(ctx: TusContext): string {
  return ctx.url.pathname.slice(ctx.url.pathname.lastIndexOf('/') + 1)
}

/** Offset, length (or the deferred marker) and expiry of an upload. */
function stateHeaders(state: UploadState): Record<string, string> {
  return {
    'upload-offset': String(state.offset),
    'upload-expires': new Date(state.expiresAt).toUTCString(),
    ...(state.length === null ? { 'upload-defer-length': '1' } : { 'upload-length': String(state.length) }),
  }
}

/** A tus error: FCT_E150 with the spec status and a reason in `meta`. */
function tusError(status: number, reason: string, message: string): FactoriaError {
  return new FactoriaError('FCT_E150', message, { status, meta: { reason } })
}

function tooLarge(): FactoriaError {
  return tusError(413, 'too-large', 'The upload is larger than its size limit.')
}

function busyError(): FactoriaError {
  return tusError(409, 'upload-locked', 'Another request is writing this upload.')
}

/** Refuses a request whose `Tus-Resumable` is not 1.0.0. Every method except OPTIONS needs it. */
function requireVersion(request: Request): void {
  if (request.headers.get('tus-resumable') !== TUS_VERSION) {
    throw tusError(412, 'unsupported-version', `Tus-Resumable must be ${TUS_VERSION}.`)
  }
}

/** A non-negative integer header, or `undefined` when absent. A malformed value is refused with 400. */
function integerHeader(value: string | null, name: string): number | undefined {
  if (value === null) return undefined
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw tusError(400, 'bad-header', `${name} must be a non-negative integer.`)
  }
  return Number(value)
}

/** Parses `Upload-Metadata`: comma-separated `key base64value` pairs. Malformed pairs are refused with 400. */
function parseMetadata(header: string | null): Record<string, string> {
  const metadata: Record<string, string> = Object.create(null)
  if (header === null) return metadata
  for (const pair of header.split(',')) {
    if (pair.trim() === '') continue
    const [key = '', value = ''] = pair.trim().split(' ')
    if (!KEY_PATTERN.test(key) || !BASE64.test(value)) {
      throw tusError(400, 'bad-metadata', 'Upload-Metadata must be comma-separated "key base64value" pairs.')
    }
    metadata[key] = value === '' ? '' : Buffer.from(value, 'base64').toString('utf8')
  }
  return metadata
}

function encodeMetadata(metadata: Readonly<Record<string, string>>): string {
  return Object.entries(metadata)
    .map(([key, value]) => (value === '' ? key : `${key} ${Buffer.from(value, 'utf8').toString('base64')}`))
    .join(',')
}

/** Parses `Upload-Checksum: <algorithm> <base64 digest>`. An unsupported algorithm is refused with 400. */
function parseChecksum(header: string | null): Checksum | undefined {
  if (header === null) return undefined
  const match = CHECKSUM_HEADER.exec(header)
  if (match === null) throw tusError(400, 'bad-checksum', 'Upload-Checksum must be "<algorithm> <base64 digest>" with sha1, sha256 or md5.')
  return { algorithm: match[1] as ChecksumAlgorithm, digest: match[2] ?? '' }
}

/** The first bytes of a staged file, for type sniffing. */
async function readHead(path: string): Promise<Uint8Array> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(SNIFF_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, SNIFF_BYTES, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

/**
 * Creates the tus 1.0.0 resumable-upload handlers. Unfinished bytes are staged under `tempDir` (default the OS temp
 * directory) and written to the disk under `directory` only when the upload is complete. Upload ids are server-generated,
 * so no path is taken from the client. Mount the returned `register` on a router with a path prefix.
 *
 * Implements the core protocol plus the creation, creation-with-upload, expiration, termination and checksum extensions.
 * Errors are `FCT_E150` with the spec status and `meta.reason`.
 */
export function tusUploads(options: TusOptions): TusRoutes {
  const { disk, maxSize } = options
  if (!Number.isSafeInteger(maxSize) || maxSize < 1) throw new RangeError(`tusUploads: maxSize must be a positive integer, got ${String(maxSize)}.`)
  const expireMs = options.expireMs ?? DEFAULT_EXPIRE_MS
  if (!Number.isSafeInteger(expireMs) || expireMs < 1) throw new RangeError(`tusUploads: expireMs must be a positive integer, got ${String(expireMs)}.`)
  const directory = normalizePath(options.directory ?? 'tus')
  const root = join(options.tempDir ?? tmpdir(), 'fct-tus')
  const allowedOrigins = new Set(options.allowedOrigins ?? [])
  const accept = options.accept
  const sniffText = accept?.includes('text/plain') === true
  /** In-process guard against two PATCH requests on one upload; the lock file below guards across processes. */
  const busy = new Set<string>()

  /** The staging directory of an upload. Only a server-generated id matching `ID_PATTERN` ever becomes a path. */
  function dirOf(id: string): string {
    if (!ID_PATTERN.test(id)) throw tusError(404, 'unknown-upload', 'Unknown upload.')
    return join(root, id)
  }

  async function readState(id: string): Promise<UploadState> {
    let raw: string
    try {
      raw = await readFile(join(dirOf(id), 'state.json'), 'utf8')
    } catch {
      throw tusError(404, 'unknown-upload', 'Unknown upload.')
    }
    return JSON.parse(raw) as UploadState
  }

  async function liveState(id: string): Promise<UploadState> {
    const state = await readState(id)
    if (state.expiresAt <= Date.now()) throw tusError(410, 'expired', 'The upload has expired.')
    return state
  }

  async function writeState(state: UploadState): Promise<void> {
    const dir = dirOf(state.id)
    const temporary = join(dir, `state.${randomBytes(6).toString('hex')}.tmp`)
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600 })
    await rename(temporary, join(dir, 'state.json'))
  }

  async function removeUpload(id: string): Promise<void> {
    await rm(dirOf(id), { recursive: true, force: true })
  }

  /** Runs `work` holding the in-process guard and the `lock` file; a concurrent holder is refused with 409. */
  async function locked<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (busy.has(id)) throw busyError()
    busy.add(id)
    try {
      const lockPath = join(dirOf(id), 'lock')
      try {
        await writeFile(lockPath, String(process.pid), { flag: 'wx', mode: 0o600 })
      } catch {
        throw busyError()
      }
      try {
        return await work()
      } finally {
        await rm(lockPath, { force: true })
      }
    } finally {
      busy.delete(id)
    }
  }

  /**
   * Streams the request body into the staging data file at the upload's offset. Bytes are kept when the request is
   * aborted or fails, and the offset moves to the bytes written. An over-size body or a checksum mismatch truncates the
   * file back to the starting offset. The caller holds the lock.
   */
  async function receive(state: UploadState, request: Request, checksum: Checksum | undefined): Promise<void> {
    const remaining = (state.length ?? maxSize) - state.offset
    const declared = integerHeader(request.headers.get('content-length'), 'Content-Length')
    if (declared !== undefined && declared > remaining) {
      void request.body?.cancel().catch(() => {})
      throw tooLarge()
    }
    const dataPath = join(dirOf(state.id), 'data')
    const hash = checksum === undefined ? undefined : createHash(checksum.algorithm)
    const reader = request.body?.getReader()
    const handle = await open(dataPath, 'r+')
    let written = 0
    let overflow = false
    let failure: unknown
    try {
      if (reader !== undefined) {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (written + value.byteLength > remaining) {
            overflow = true
            await reader.cancel().catch(() => {})
            break
          }
          await handle.write(value, 0, value.byteLength, state.offset + written)
          hash?.update(value)
          written += value.byteLength
        }
      }
    } catch (error) {
      failure = error
    } finally {
      await handle.close()
    }
    // The kernel's own body cap (FCT_E043) is the same limit seen from the route, so it answers as tus 413 too.
    if (overflow || (isFactoriaError(failure) && failure.code === 'FCT_E043')) {
      await truncate(dataPath, state.offset)
      throw tooLarge()
    }
    if (failure !== undefined) {
      // Keep what reached the staging file: the offset is its real size, so a resume starts exactly after it.
      state.offset = (await stat(dataPath)).size
      state.expiresAt = Date.now() + expireMs
      await writeState(state)
      throw failure
    }
    if (checksum !== undefined && hash?.digest('base64') !== checksum.digest) {
      await truncate(dataPath, state.offset)
      throw tusError(460, 'checksum-mismatch', 'The Upload-Checksum does not match the request body.')
    }
    state.offset += written
    state.expiresAt = Date.now() + expireMs
    await writeState(state)
  }

  /**
   * Finishes an upload whose bytes are all present: sniffs the type against `accept`, writes the staged file to the disk
   * under `directory/<id>`, runs `onComplete`, then removes the staging files. The caller holds the lock.
   */
  async function complete(state: UploadState, ctx: TusContext): Promise<void> {
    const dataPath = join(dirOf(state.id), 'data')
    const type = sniffType(await readHead(dataPath), { text: sniffText })
    if (accept !== undefined && (type === undefined || !accept.includes(type))) {
      await removeUpload(state.id)
      throw tusError(415, 'unsupported-type', 'The uploaded content is not an accepted type.')
    }
    const key = `${directory}/${state.id}`
    const visibility = { visibility: 'private' } as const
    await (disk.putFile !== undefined
      ? disk.putFile(key, dataPath, visibility)
      : disk.put(key, Readable.toWeb(createReadStream(dataPath)) as ReadableStream<Uint8Array>, visibility))
    const upload: TusUpload = { id: state.id, path: key, size: state.offset, metadata: state.metadata, type }
    await options.onComplete?.(upload, ctx)
    await removeUpload(state.id)
  }

  /** CORS headers for an allowed origin, or none. */
  function cors(request: Request): Record<string, string> {
    const origin = request.headers.get('origin')
    if (origin === null || !allowedOrigins.has(origin)) return {}
    return { 'access-control-allow-origin': origin, 'access-control-expose-headers': EXPOSED_HEADERS, vary: 'origin' }
  }

  function answer(request: Request, status: number, headers: Record<string, string> = {}): Response {
    return new Response(null, { status, headers: { 'tus-resumable': TUS_VERSION, ...cors(request), ...headers } })
  }

  function preflight(ctx: TusContext): Response {
    const allowed = cors(ctx.request)
    const preflightHeaders = Object.keys(allowed).length === 0 ? {} : { 'access-control-allow-methods': 'POST, HEAD, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': 'Tus-Resumable, Upload-Length, Upload-Defer-Length, Upload-Metadata, Upload-Offset, Upload-Checksum, Content-Type' }
    return new Response(null, {
      status: 204,
      headers: { 'tus-version': TUS_VERSION, 'tus-extension': TUS_EXTENSION, 'tus-max-size': String(maxSize), 'tus-checksum-algorithm': CHECKSUM_ALGORITHMS.join(','), ...allowed, ...preflightHeaders },
    })
  }

  /** POST: creation, and creation-with-upload when the body is `application/offset+octet-stream`. */
  async function createUpload(ctx: TusContext, base: string): Promise<Response> {
    requireVersion(ctx.request)
    const headers = ctx.request.headers
    const length = integerHeader(headers.get('upload-length'), 'Upload-Length')
    const defer = headers.get('upload-defer-length')
    // Exactly one of the two length headers, and the deferred one must be `1`.
    if ((length === undefined) === (defer === null) || (defer !== null && defer !== '1')) {
      throw tusError(400, 'bad-length', 'Send exactly one of Upload-Length, or Upload-Defer-Length: 1.')
    }
    if (length !== undefined && length > maxSize) throw tooLarge()
    const metadata = parseMetadata(headers.get('upload-metadata'))
    const checksum = parseChecksum(headers.get('upload-checksum'))
    const id = randomBytes(16).toString('base64url')
    const dir = dirOf(id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(join(dir, 'data'), '', { flag: 'wx', mode: 0o600 })
    const state: UploadState = { id, length: length ?? null, offset: 0, metadata, expiresAt: Date.now() + expireMs }
    await writeState(state)
    await locked(id, async () => {
      if (headers.get('content-type') === PATCH_TYPE) await receive(state, ctx.request, checksum)
      if (state.length !== null && state.offset === state.length) await complete(state, ctx)
    })
    return answer(ctx.request, 201, { location: new URL(`${base}/${id}`, ctx.url).href, ...stateHeaders(state) })
  }

  /** HEAD: the offset and length, with `no-store` so no cache keeps a stale offset. */
  async function inspect(ctx: TusContext, id: string): Promise<Response> {
    requireVersion(ctx.request)
    const state = await liveState(id)
    const metadata = encodeMetadata(state.metadata)
    return answer(ctx.request, 200, {
      'cache-control': 'no-store',
      ...stateHeaders(state),
      ...(metadata === '' ? {} : { 'upload-metadata': metadata }),
    })
  }

  /** PATCH: appends a chunk at the current offset, and completes the upload when the last byte arrives. */
  async function advance(ctx: TusContext, id: string): Promise<Response> {
    requireVersion(ctx.request)
    if (ctx.request.headers.get('content-type') !== PATCH_TYPE) {
      throw tusError(415, 'wrong-content-type', `Content-Type must be ${PATCH_TYPE}.`)
    }
    await liveState(id)
    const headers = ctx.request.headers
    const offset = integerHeader(headers.get('upload-offset'), 'Upload-Offset')
    if (offset === undefined) throw tusError(400, 'bad-header', 'Upload-Offset is required.')
    const declared = integerHeader(headers.get('upload-length'), 'Upload-Length')
    const checksum = parseChecksum(headers.get('upload-checksum'))
    const state = await locked(id, async () => {
      const current = await liveState(id)
      if (current.offset !== offset) {
        throw tusError(409, 'offset-mismatch', `Upload-Offset ${offset} does not match the upload offset ${current.offset}.`)
      }
      if (declared !== undefined) {
        if (current.length === null) {
          if (declared > maxSize) throw tooLarge()
          if (declared < current.offset) throw tusError(400, 'length-mismatch', 'Upload-Length is smaller than the bytes already received.')
          current.length = declared
        } else if (current.length !== declared) {
          throw tusError(400, 'length-mismatch', 'Upload-Length cannot change once it is set.')
        }
      }
      await receive(current, ctx.request, checksum)
      if (current.length !== null && current.offset === current.length) await complete(current, ctx)
      return current
    })
    return answer(ctx.request, 204, stateHeaders(state))
  }

  /** DELETE: termination, removing the staging files. */
  async function terminate(ctx: TusContext, id: string): Promise<Response> {
    requireVersion(ctx.request)
    await liveState(id)
    await locked(id, () => removeUpload(id))
    return answer(ctx.request, 204)
  }

  return {
    register(router: Router, prefix: string): void {
      const base = prefix.replace(/\/+$/, '')
      if (!/^\/[^:*\s]+$/.test(base)) throw new RangeError(`tusUploads: prefix must be a path such as /files, got "${prefix}".`)
      const item = `${base}/:id`
      router.on('OPTIONS', base, preflight)
      router.on('OPTIONS', item, preflight)
      router.post(base, { bodyLimit: maxSize }, (ctx) => createUpload(ctx, base))
      router.on('HEAD', item, (ctx) => inspect(ctx, idOf(ctx)))
      router.patch(item, { bodyLimit: maxSize }, (ctx) => advance(ctx, idOf(ctx)))
      router.delete(item, (ctx) => terminate(ctx, idOf(ctx)))
    },
    async pruneExpired(): Promise<number> {
      let entries: string[]
      try {
        entries = await readdir(root)
      } catch {
        return 0
      }
      let removed = 0
      for (const id of entries) {
        if (!ID_PATTERN.test(id) || busy.has(id)) continue
        const state = await readState(id).catch(() => undefined)
        if (state !== undefined && state.expiresAt <= Date.now()) {
          await removeUpload(id)
          removed++
        }
      }
      return removed
    },
  }
}
