import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from '@factoria-js/support/fs'
import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import { parseMultipart } from '@factoria-js/http'
import type { DetectedType, SniffOptions, SpooledUpload, SpooledUploads, SpoolUploadOptions, StoredUpload, StoredUploads, StreamingUploadOptions, UploadOptions } from './contracts.ts'
import { normalizePath } from './paths.ts'

/**
 * Extension written for each sniffed type, and the client-side extensions that may accompany it. A container
 * (ZIP, OLE) is stored under the client's extension when that is one of its Office types, else the default.
 */
const TYPES: Readonly<Record<DetectedType, { readonly extension: string; readonly accepted: readonly string[]; readonly keepsName?: true }>> = {
  'image/png': { extension: 'png', accepted: ['png'] },
  'image/jpeg': { extension: 'jpg', accepted: ['jpg', 'jpeg', 'jpe', 'jfif'] },
  'image/gif': { extension: 'gif', accepted: ['gif'] },
  'image/webp': { extension: 'webp', accepted: ['webp'] },
  'application/pdf': { extension: 'pdf', accepted: ['pdf'] },
  'application/zip': { extension: 'zip', accepted: ['zip', 'xlsx', 'xlsm', 'docx', 'pptx'], keepsName: true },
  'application/x-ole-storage': { extension: 'xls', accepted: ['xls', 'doc', 'ppt'], keepsName: true },
  'video/mp4': { extension: 'mp4', accepted: ['mp4', 'm4v'] },
  'video/quicktime': { extension: 'mov', accepted: ['mov', 'qt'] },
  'video/3gpp': { extension: '3gp', accepted: ['3gp', '3gpp'] },
  'video/3gpp2': { extension: '3g2', accepted: ['3g2', '3gpp2'] },
  'video/webm': { extension: 'webm', accepted: ['webm'] },
  'video/x-matroska': { extension: 'mkv', accepted: ['mkv'] },
  'video/x-msvideo': { extension: 'avi', accepted: ['avi'] },
  'text/plain': { extension: 'txt', accepted: ['txt', 'csv', 'tsv', 'log', 'md'], keepsName: true },
}

/** ISO BMFF brands that belong to still images or audio and must not sniff as video. */
const REFUSED_FTYP_BRANDS: ReadonlySet<string> = new Set([
  'avif',
  'avis',
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
  'mif1',
  'msf1',
  'M4A ',
  'M4B ',
  'm4a ',
  'm4b ',
])

function asciiAt(bytes: Uint8Array, start: number, end: number): string {
  let out = ''
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]!)
  return out
}

function ftypMime(brand: string): DetectedType | undefined {
  if (brand === 'qt  ') return 'video/quicktime'
  if (brand.startsWith('3gp')) return 'video/3gpp'
  if (brand.startsWith('3g2')) return 'video/3gpp2'
  if (brand === 'mp41' || brand === 'mp42' || brand === 'isom' || brand === 'avc1' || brand === 'M4V ' || brand === 'm4v ' || brand === 'mp4 ') return 'video/mp4'
  return undefined
}

function sniffIsoBmff(bytes: Uint8Array): { readonly matched: false } | { readonly matched: true; readonly type: DetectedType | undefined } {
  if (bytes.byteLength < 12 || !startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) return { matched: false }
  const boxSize = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0
  if (boxSize < 12) return { matched: false }
  const majorBrand = asciiAt(bytes, 8, 12)
  const compatible: string[] = []
  const limit = Math.min(boxSize, bytes.byteLength)
  for (let offset = 16; offset + 4 <= limit; offset += 4) compatible.push(asciiAt(bytes, offset, offset + 4))
  if (REFUSED_FTYP_BRANDS.has(majorBrand) || compatible.some((brand) => REFUSED_FTYP_BRANDS.has(brand))) {
    return { matched: true, type: undefined }
  }
  const direct = ftypMime(majorBrand)
  if (direct !== undefined) return { matched: true, type: direct }
  for (const brand of compatible) {
    const mapped = ftypMime(brand)
    if (mapped !== undefined) return { matched: true, type: mapped }
  }
  return { matched: true, type: undefined }
}

function readEbmlVint(bytes: Uint8Array, offset: number, keepMarker: boolean, maxWidth: number): { readonly value: number; readonly next: number; readonly unknown: boolean } | undefined {
  if (offset >= bytes.byteLength) return undefined
  const first = bytes[offset]!
  if (first === 0) return undefined
  const width = Math.clz32(first) - 24 + 1
  if (width > maxWidth || offset + width > bytes.byteLength) return undefined
  const firstBits = keepMarker ? first : first & ((1 << (8 - width)) - 1)
  let value = firstBits
  let allOnes = firstBits === (1 << (8 - width)) - 1
  for (let i = 1; i < width; i++) {
    const byte = bytes[offset + i]!
    value = value * 256 + byte
    if (byte !== 0xff) allOnes = false
  }
  return { value, next: offset + width, unknown: !keepMarker && allOnes }
}

function sniffEbml(bytes: Uint8Array): { readonly matched: false } | { readonly matched: true; readonly type: DetectedType | undefined } {
  if (bytes.byteLength < 4 || !startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return { matched: false }
  const headerSize = readEbmlVint(bytes, 4, false, 8)
  if (headerSize === undefined) return { matched: true, type: undefined }
  const end = headerSize.unknown ? bytes.byteLength : Math.min(bytes.byteLength, headerSize.next + headerSize.value)
  let cursor = headerSize.next
  while (cursor < end) {
    const id = readEbmlVint(bytes, cursor, true, 4)
    if (id === undefined) break
    const size = readEbmlVint(bytes, id.next, false, 8)
    if (size === undefined || size.unknown) break
    const dataStart = size.next
    const dataEnd = dataStart + size.value
    if (dataEnd > end) break
    if (id.value === 0x4282) {
      const docType = asciiAt(bytes, dataStart, dataEnd).replace(/\0+$/, '')
      if (docType === 'webm') return { matched: true, type: 'video/webm' }
      if (docType === 'matroska') return { matched: true, type: 'video/x-matroska' }
      return { matched: true, type: undefined }
    }
    cursor = dataEnd
  }
  return { matched: true, type: undefined }
}

function isValidUtf8Text(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0 || bytes.includes(0)) return false
  try {
    // `stream: true` accepts an incomplete multi-byte sequence cut at the end of a head slice
    // while still rejecting invalid bytes, surrogates and overlong encodings.
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true })
    return true
  } catch {
    return false
  }
}

/** Name parts that make a server execute or interpret a file; refused anywhere in the client's file name. */
const EXECUTABLE_PARTS = new Set([
  'php', 'php3', 'php4', 'php5', 'php7', 'php8', 'phtml', 'phar', 'phps', 'pht', 'asp', 'aspx', 'ashx', 'jsp', 'jspx', 'cgi', 'pl', 'py', 'rb', 'sh', 'bash',
  'exe', 'dll', 'bat', 'cmd', 'com', 'msi', 'js', 'mjs', 'html', 'htm', 'svg', 'htaccess',
])

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0): boolean => signature.every((value, index) => bytes[offset + index] === value)

/**
 * Recognises a file type from its first bytes. Returns `undefined` for anything else.
 * Plain text (`text/plain`) is only returned when `{ text: true }` is passed and the bytes are NUL-free valid UTF-8.
 */
export function sniffType(bytes: Uint8Array, options?: SniffOptions): DetectedType | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif'
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp'
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x41, 0x56, 0x49, 0x20], 8)) return 'video/x-msvideo'
  // PDF readers accept the header anywhere in the first 1024 bytes; we insist on the start.
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf'
  // ZIP containers (XLSX, DOCX, PPTX, XLSM) and legacy OLE files (XLS, DOC, PPT) are told apart by the Office extension.
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) || startsWith(bytes, [0x50, 0x4b, 0x05, 0x06])) return 'application/zip'
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return 'application/x-ole-storage'
  const iso = sniffIsoBmff(bytes)
  if (iso.matched) return iso.type
  const ebml = sniffEbml(bytes)
  if (ebml.matched) return ebml.type
  if (options?.text === true && isValidUtf8Text(bytes)) return 'text/plain'
  return undefined
}

function refuse(reason: string, meta: Record<string, unknown> = {}, status?: number): never {
  throw new FactoriaError('FCT_E104', `The upload was refused: ${reason}.`, { meta: { reason, ...meta }, expose: false, ...(status === undefined ? {} : { status }) })
}

/** A harmless label for the client's file name: base name only, no control characters, at most 120 characters. */
function labelOf(name: string, maxLength: number): string {
  const base = name.replaceAll('\\', '/').split('/').pop() ?? ''
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return cleaned.slice(0, maxLength)
}

/** `parseMultipart` reasons for an exceeded count or size limit; every other FCT_E124 reason is a malformed body. */
const LIMIT_REASONS: ReadonlySet<string> = new Set(['the body has more files than maxFiles', 'the body has more fields than maxFields', 'the body has more parts than maxParts', 'a field is larger than maxFieldSize'])

/** Checks `limitStatus` and `maxLabelLength` and returns their values, defaulting to 400 and 120. */
function resolveLimits(options: { readonly limitStatus?: 400 | 422; readonly maxLabelLength?: number }): { readonly limitStatus: 400 | 422; readonly maxLabelLength: number } {
  const limitStatus = options.limitStatus ?? 400
  if (limitStatus !== 400 && limitStatus !== 422) throw new RangeError(`limitStatus must be 400 or 422, got ${String(limitStatus)}`)
  const maxLabelLength = options.maxLabelLength ?? 120
  if (!Number.isInteger(maxLabelLength) || maxLabelLength < 1 || maxLabelLength > 255) throw new RangeError(`maxLabelLength must be an integer from 1 to 255, got ${String(maxLabelLength)}`)
  return { limitStatus, maxLabelLength }
}

/** Refuses a client name with an executable part or, unless `checkExtension` is false, an extension that does not fit the sniffed type. */
function checkName(label: string, detected: DetectedType, checkExtension: boolean): string {
  const parts = label.toLowerCase().split('.').slice(1)
  if (parts.some((part) => EXECUTABLE_PARTS.has(part))) refuse('the file name has an executable extension', { detected })
  const last = parts.at(-1)
  const { extension, accepted, keepsName } = TYPES[detected]
  if (checkExtension && last !== undefined && !accepted.includes(last)) refuse(`the file name extension ".${last}" does not match the content (${detected})`, { detected })
  return keepsName === true && last !== undefined && accepted.includes(last) ? last : extension
}

function checkDisk(options: UploadOptions): string {
  if (options.disk.visibility === 'public' && options.allowPublicDisk !== true) {
    throw new FactoriaError('FCT_E104', 'The upload was refused: uploads must not be stored on a public disk.', { meta: { reason: 'public-disk' } })
  }
  return options.directory === undefined ? 'uploads' : normalizePath(options.directory)
}

/** Bytes needed before a type can be decided (covers ISO BMFF `ftyp`, EBML headers and initial text checks). */
const SNIFF_BYTES = 512

/**
 * Wraps a file stream: holds the first bytes until the type is known, checks it, then lets bytes
 * through while counting them against `maxBytes`. Nothing is buffered beyond those first bytes.
 */
interface Decision {
  readonly detected: DetectedType
  readonly extension: string
}

interface GuardOptions {
  readonly maxBytes: number
  readonly allowedTypes: readonly DetectedType[]
  readonly checksum?: 'sha256'
  readonly checkExtension?: boolean
}

/**
 * Checks a file while it streams: the first bytes are held until the type is decided (no chunk leaves
 * before that), then every byte is counted against `maxBytes`. `open()` reads up to the decision and
 * returns the type plus a stream that replays the held bytes and continues from the source.
 */
function guardedStream(source: ReadableStream<Uint8Array>, options: GuardOptions, label: string): { open(): Promise<{ readonly decision: Decision; readonly stream: ReadableStream<Uint8Array> }>; size(): number; checksum(): string | undefined } {
  let size = 0
  let head = new Uint8Array(0)
  let decision: Decision | undefined
  const hash = options.checksum === 'sha256' ? createHash('sha256') : undefined
  const sniffOptions: SniffOptions = { text: options.allowedTypes.includes('text/plain') }
  const decide = (controller: TransformStreamDefaultController<Uint8Array>): void => {
    const detected = sniffType(head, sniffOptions)
    if (detected === undefined) refuse('the file content is not a recognised type')
    if (!options.allowedTypes.includes(detected)) refuse(`the type ${detected} is not allowed`, { detected })
    decision = { detected, extension: checkName(label, detected, options.checkExtension !== false) }
    hash?.update(head)
    controller.enqueue(head)
  }
  const guard = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength
      if (size > options.maxBytes) refuse('the file is larger than the size limit', { size, maxBytes: options.maxBytes })
      if (decision !== undefined) {
        hash?.update(chunk)
        return controller.enqueue(chunk)
      }
      const joined = new Uint8Array(head.byteLength + chunk.byteLength)
      joined.set(head)
      joined.set(chunk, head.byteLength)
      head = joined
      if (head.byteLength >= SNIFF_BYTES) decide(controller)
    },
    flush(controller) {
      if (size === 0) refuse('the file is empty')
      if (decision === undefined) decide(controller)
    },
  })
  const reader = source.pipeThrough(guard).getReader()
  return {
    size: () => size,
    checksum: () => hash?.digest('hex'),
    async open() {
      // The guard emits nothing before deciding, so the first chunk out means the type is known;
      // a refusal surfaces here as the read's rejection.
      const first = await reader.read()
      if (first.done || decision === undefined) refuse('the file is empty')
      let held: Uint8Array | undefined = first.value
      const stream = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (held !== undefined) {
              controller.enqueue(held)
              held = undefined
              return
            }
            const next = await reader.read()
            if (next.done) controller.close()
            else controller.enqueue(next.value)
          },
          cancel: (reason) => reader.cancel(reason),
        },
        { highWaterMark: 0 },
      )
      return { decision, stream }
    },
  }
}

interface MultipartConsumeOptions {
  readonly maxBytes: number
  readonly allowedTypes: readonly DetectedType[]
  readonly fields?: readonly string[]
  readonly maxFiles?: number
  readonly maxFieldSize?: number
  readonly maxFields?: number
  readonly limitStatus?: 400 | 422
  readonly maxLabelLength?: number
  readonly checksum?: 'sha256'
  readonly checkExtension?: boolean
}

/**
 * Shared streaming `multipart/form-data` loop used by both `storeUploads` and `spoolUploads`.
 * Enforces framing, field allowlists, size bounds, type sniffing and name checks before handing
 * each validated file stream to `onFile`.
 */
async function consumeMultipart(
  ctx: Pick<HttpContext, 'request' | 'headers'>,
  options: MultipartConsumeOptions,
  onFile: (part: {
    readonly field: string
    readonly label: string
    readonly decision: Decision
    readonly stream: ReadableStream<Uint8Array>
    readonly size: () => number
    readonly checksum: () => string | undefined
  }) => Promise<void>,
): Promise<Readonly<Record<string, string | readonly string[]>>> {
  const maxFiles = options.maxFiles ?? 1
  // Option errors are the caller's, so they are reported before the request is looked at.
  const { limitStatus, maxLabelLength } = resolveLimits(options)
  const contentType = (ctx.headers.get('content-type') ?? '').toLowerCase()
  if (!contentType.startsWith('multipart/form-data')) refuse('the request is not multipart/form-data', {}, 415)

  const fields: Record<string, string | string[]> = Object.create(null)
  let fileCount = 0
  const parts = parseMultipart(ctx.request, {
    maxFiles,
    maxFileSize: options.maxBytes,
    maxFieldSize: options.maxFieldSize ?? 65_536,
    maxFields: options.maxFields ?? 100,
  })
  try {
    for await (const part of parts) {
      if (part.kind === 'field') {
        if (UNSAFE_FIELD_NAMES.has(part.name)) continue
        const existing = fields[part.name]
        fields[part.name] = existing === undefined ? part.value : [...(Array.isArray(existing) ? existing : [existing]), part.value]
        continue
      }
      if (options.fields !== undefined && !options.fields.includes(part.name)) {
        await part.stream.cancel()
        refuse(`the form field "${part.name}" does not accept files`)
      }
      const label = labelOf(part.filename, maxLabelLength)
      const guarded = guardedStream(part.stream, options, label)
      const { decision, stream } = await guarded.open()
      await onFile({ field: part.name, label, decision, stream, size: guarded.size, checksum: guarded.checksum })
      fileCount++
    }
  } catch (error) {
    // Only a count or size limit is answered with `limitStatus`; a malformed body keeps its 400.
    if (limitStatus === 422 && isFactoriaError(error) && error.code === 'FCT_E124' && LIMIT_REASONS.has(String(error.meta.reason))) {
      throw new FactoriaError('FCT_E124', error.message, { status: 422, meta: error.meta, expose: error.expose, cause: error })
    }
    throw error
  }
  if (fileCount === 0) refuse('the form has no file')
  return fields
}

/**
 * Stores every uploaded file of a `multipart/form-data` request while it streams in: nothing is held
 * whole in memory, so files of hundreds of MB use a few hundred KB (local disk) or about
 * `partSize × (concurrency + 1)` (S3 disk).
 *
 * The rules are those of {@link storeUpload}: the type comes from the first bytes, never from the
 * client; executable or mismatched names are refused; the stored path is `<directory>/<uuid>.<ext>`;
 * public disks are refused unless `allowPublicDisk`. `maxBytes` is enforced while bytes arrive, so an
 * oversized file is cut off as soon as it crosses the limit.
 *
 * On any refusal or error, every file this call stored (including a partly written one) is deleted
 * before the error is thrown. Refusals are FCT_E104 (422), or 415 when the request is not `multipart/form-data`; a malformed body or exceeded part limit is
 * FCT_E124 (400); a file over `maxBytes` is FCT_E043 (413); the route's `bodyLimit` still applies (FCT_E043, 413), so raise it for upload routes.
 */
export async function storeUploads(ctx: Pick<HttpContext, 'request' | 'headers'>, options: StreamingUploadOptions): Promise<StoredUploads> {
  const directory = checkDisk(options)
  const files: (StoredUpload & { field: string })[] = []
  let pending: string | undefined
  try {
    const fields = await consumeMultipart(ctx, options, async ({ field, label, decision, stream, size, checksum }) => {
      const path = storedPath(directory, options, { field, originalName: label, extension: decision.extension, mimeType: decision.detected })
      pending = path
      await options.disk.put(path, stream, { contentType: decision.detected, visibility: options.visibility, signal: options.signal })
      pending = undefined
      const digest = checksum()
      files.push({ field, path, size: size(), mimeType: decision.detected, originalName: label, ...(digest === undefined ? {} : { checksum: digest }) })
    })
    return { files, fields }
  } catch (error) {
    const stored = [...files.map((file) => file.path), ...(pending === undefined ? [] : [pending])]
    await Promise.allSettled(stored.map((path) => options.disk.delete(path)))
    throw error
  }
}

/**
 * Streams validated `multipart/form-data` uploads into temporary local files (mode `0o600`) with the
 * same size, type and filename rules as {@link storeUploads}.
 *
 * Returns an `AsyncDisposable` result (`await using`) whose `[Symbol.asyncDispose]()` deletes all
 * temporary files and the temporary spool directory. On any refusal, abort or parse error, all
 * temporary files created so far are removed before the error is thrown.
 */
export async function spoolUploads(ctx: Pick<HttpContext, 'request' | 'headers'>, options: SpoolUploadOptions): Promise<SpooledUploads> {
  const dir = await mkdtemp(join(options.tempDir ?? tmpdir(), 'fct-spool-'))
  const files: SpooledUpload[] = []
  const isAborted = (): boolean => options.signal?.aborted === true
  try {
    const fields = await consumeMultipart(ctx, { ...options, checksum: 'sha256' }, async ({ field, label, decision, stream, size, checksum }) => {
      if (isAborted()) {
        await stream.cancel()
        throw new FactoriaError('FCT_E125', 'Upload spooling failed: the caller aborted the upload.', { meta: { reason: 'aborted' }, cause: options.signal?.reason })
      }
      const tempPath = join(dir, `${randomUUID()}.${decision.extension}`)
      try {
        await pipeline(Readable.fromWeb(stream as import('node:stream/web').ReadableStream<Uint8Array>), createWriteStream(tempPath, { flags: 'wx', mode: 0o600 }), { signal: options.signal })
      } catch (error) {
        if (isAborted()) {
          throw new FactoriaError('FCT_E125', 'Upload spooling failed: the caller aborted the upload.', { meta: { reason: 'aborted' }, cause: options.signal?.reason ?? error })
        }
        throw error
      }
      files.push({
        field,
        name: label,
        path: tempPath,
        type: decision.detected,
        size: size(),
        checksum: checksum() ?? '',
      })
    })
    return {
      files,
      fields,
      async [Symbol.asyncDispose](): Promise<void> {
        await rm(dir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * The disk path of one stored file: `<directory>/<key>`. The default key is `<uuid>.<extension>`. A `key` callback
 * result is normalised like any path, and refused with FCT_E104 when it is empty, absolute or leaves `directory`.
 */
function storedPath(directory: string, options: StreamingUploadOptions, file: { field: string; originalName: string; extension: string; mimeType: DetectedType }): string {
  if (options.key === undefined) return `${directory}/${randomUUID()}.${file.extension}`
  const key = normalizePath(options.key(file))
  const path = normalizePath(`${directory}/${key}`)
  if (!path.startsWith(`${directory}/`)) refuse('the key leaves the upload directory', { directory })
  return path
}

/** Field names dropped from `StoredUploads.fields` so they cannot shadow prototype members. */
const UNSAFE_FIELD_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Stores one uploaded file safely (#25).
 *
 * - Reads `multipart/form-data` with `request.formData()`; the HTTP kernel's body limit applies.
 * - Refuses the file when it is larger than `maxBytes`, empty, or not a `File` (FCT_E104).
 * - Decides the type from the first bytes, never from the client's `Content-Type` or file name.
 * - Refuses file names with an executable part (`shell.php.png`) or, unless `checkExtension` is false, an extension that does not fit the real type.
 * - Refuses a request that is not `multipart/form-data` with 415 (FCT_E104).
 * - Writes to `<directory>/<uuid>.<extension>`: the name is generated here, the client's name is never a path.
 * - Refuses disks whose `visibility` is `public` unless `allowPublicDisk` is set.
 */
export async function storeUpload(ctx: Pick<HttpContext, 'request' | 'headers'>, field: string, options: UploadOptions): Promise<StoredUpload> {
  const directory = checkDisk(options)

  // Option errors are the caller's, so they are reported before the request is looked at.
  const { maxLabelLength } = resolveLimits(options)
  const declared = Number(ctx.headers.get('content-length'))
  // Multipart framing adds a little to the file size; anything far beyond maxBytes is refused before it is read.
  if (Number.isFinite(declared) && declared > options.maxBytes + 1_048_576) refuse('the request body is larger than the size limit', { maxBytes: options.maxBytes })

  const contentType = (ctx.headers.get('content-type') ?? '').toLowerCase()
  if (!contentType.startsWith('multipart/form-data')) refuse('the request is not multipart/form-data', {}, 415)

  let form: FormData
  try {
    form = await ctx.request.formData()
  } catch (cause) {
    if (cause instanceof FactoriaError) throw cause
    throw new FactoriaError('FCT_E104', 'The upload was refused: the multipart body could not be read.', { meta: { reason: 'malformed' }, cause })
  }
  const file = form.get(field)
  if (!(file instanceof File)) refuse(`the form has no file in field "${field}"`)
  if (file.size === 0) refuse('the file is empty')
  if (file.size > options.maxBytes) refuse('the file is larger than the size limit', { size: file.size, maxBytes: options.maxBytes })

  const bytes = new Uint8Array(await file.arrayBuffer())
  const detected = sniffType(bytes, { text: options.allowedTypes.includes('text/plain') })
  if (detected === undefined) refuse('the file content is not a recognised type')
  if (!options.allowedTypes.includes(detected)) refuse(`the type ${detected} is not allowed`, { detected })

  const label = labelOf(file.name, maxLabelLength)
  const extension = checkName(label, detected, options.checkExtension !== false)

  const path = `${directory}/${randomUUID()}.${extension}`
  await options.disk.put(path, bytes, { contentType: detected })
  return { path, size: bytes.byteLength, mimeType: detected, originalName: label }
}
