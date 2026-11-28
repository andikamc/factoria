import { FactoriaError, isFactoriaError } from '@factoria-js/core'

/**
 * A streaming `multipart/form-data` parser. It reads the request body incrementally and yields the
 * parts in order; a file part's bytes are pulled from the body only while its stream is read, so a
 * file can be piped to a disk or S3 before the next part is touched (backpressure). At most about one
 * body chunk plus one boundary length is held at a time.
 */

/** Limits of {@link parseMultipart}. Every exceeded limit is FCT_E124 (400), except an over-size file: FCT_E043 (413). */
export interface MultipartOptions {
  /** Largest field value in bytes. Default 1 MiB. */
  readonly maxFieldSize?: number
  /** Most non-file fields. Default 1000. */
  readonly maxFields?: number
  /** Largest file in bytes. Default: no limit besides the route's `bodyLimit`. */
  readonly maxFileSize?: number
  /** Most file parts. Default 10. */
  readonly maxFiles?: number
  /** Most parts of any kind. Default 1000. */
  readonly maxParts?: number
  /** Largest header block of one part (and largest preamble), in bytes. Default 8 KiB. */
  readonly maxHeaderSize?: number
}

/** A non-file part. */
export interface MultipartField {
  readonly kind: 'field'
  readonly name: string
  /** The value decoded as UTF-8. */
  readonly value: string
  /** The part's `Content-Type`, lower-cased; `text/plain` when absent. */
  readonly type: string
}

/** A file part: its bytes are read from the request only as `stream` is read. */
export interface MultipartFile {
  readonly kind: 'file'
  readonly name: string
  /**
   * The client's file name reduced to a display label: base name only, no path separators, no control
   * or bidirectional-override characters, at most 255 characters. It is attacker-controlled: NEVER use
   * it as a file-system path or storage key.
   */
  readonly filename: string
  /** The client's claimed `Content-Type`, lower-cased (`application/octet-stream` when absent). Untrusted. */
  readonly type: string
  /**
   * The file bytes. Read (or cancel) it before asking for the next part; when the next part is asked
   * for first, the rest of this file is read and discarded, and reading this stream afterwards errors.
   */
  readonly stream: ReadableStream<Uint8Array>
}

export type MultipartPart = MultipartField | MultipartFile

const DEFAULTS = {
  maxFieldSize: 1_048_576,
  maxFields: 1000,
  maxFileSize: Number.POSITIVE_INFINITY,
  maxFiles: 10,
  maxParts: 1000,
  maxHeaderSize: 8192,
} as const

const HEADER_END = Buffer.from('\r\n\r\n', 'latin1')
const EMPTY = Buffer.alloc(0)
const MAX_PADDING = 64
const TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]+$/
// RFC 2046: 1 to 70 characters, no trailing space.
const BOUNDARY = /^[0-9A-Za-z'()+_,\-./:=? ]{0,69}[0-9A-Za-z'()+_,\-./:=?]$/
// eslint-disable-next-line no-control-regex
const UNSAFE_LABEL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
// eslint-disable-next-line no-control-regex
const UNSAFE_HEADER_VALUE = /[\r\n\0]/

function invalid(reason: string, meta: Record<string, unknown> = {}, cause?: unknown): FactoriaError {
  return new FactoriaError('FCT_E124', `Invalid multipart body: ${reason}.`, { meta: { reason, ...meta }, expose: true, ...(cause === undefined ? {} : { cause }) })
}

/**
 * The client's file name as a harmless display label: the last path segment (`/` and `\` both
 * separate), without control or bidi-override characters, trimmed, at most 255 characters; `.` and
 * `..` become empty. Display only: it is never safe as a path.
 */
export function displayFilename(raw: string): string {
  const base = (raw.replaceAll('\\', '/').split('/').pop() ?? '').replace(UNSAFE_LABEL, '').trim().slice(0, 255)
  return base === '.' || base === '..' ? '' : base
}

interface Parameters {
  readonly value: string
  readonly params: ReadonlyMap<string, string>
}

/** `form-data; name="a"; filename="b"` → `{ value: 'form-data', params }`. Repeated parameters are refused. */
function parseParameters(header: string): Parameters {
  const semi = header.indexOf(';')
  const value = (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase()
  const params = new Map<string, string>()
  let index = semi === -1 ? header.length : semi + 1
  const skipSpace = (): void => {
    while (header.charAt(index) === ' ' || header.charAt(index) === '\t') index++
  }
  while (index < header.length) {
    while (header.charAt(index) === ' ' || header.charAt(index) === '\t' || header.charAt(index) === ';') index++
    if (index >= header.length) break
    const equals = header.indexOf('=', index)
    if (equals === -1) throw invalid('a header parameter has no value')
    const name = header.slice(index, equals).trim().toLowerCase()
    if (!TOKEN.test(name)) throw invalid('a header parameter name is not a token')
    index = equals + 1
    skipSpace()
    let parsed = ''
    if (header.charAt(index) === '"') {
      index++
      let closed = false
      while (index < header.length) {
        const char = header.charAt(index)
        if (char === '\\' && index + 1 < header.length) {
          parsed += header.charAt(index + 1)
          index += 2
          continue
        }
        index++
        if (char === '"') {
          closed = true
          break
        }
        parsed += char
      }
      if (!closed) throw invalid('a quoted header parameter is not closed')
      skipSpace()
      if (index < header.length && header.charAt(index) !== ';') throw invalid('unexpected text after a quoted header parameter')
    } else {
      const end = header.indexOf(';', index)
      parsed = (end === -1 ? header.slice(index) : header.slice(index, end)).trim()
      index = end === -1 ? header.length : end
    }
    if (params.has(name)) throw invalid(`the header parameter "${name}" is repeated`)
    params.set(name, parsed)
  }
  return { value, params }
}

/** RFC 5987 `charset'language'percent-encoded` (UTF-8 and ISO-8859-1); `undefined` when it cannot be decoded. */
function decodeExtendedValue(value: string): string | undefined {
  const match = /^([!#$%&+^`{}~0-9A-Za-z-]+)'[0-9A-Za-z-]*'(.*)$/.exec(value)
  if (match === null) return undefined
  const charset = (match[1] ?? '').toLowerCase()
  const encoded = match[2] ?? ''
  const bytes: number[] = []
  for (let index = 0; index < encoded.length; index++) {
    const char = encoded.charCodeAt(index)
    if (char === 0x25) {
      const hex = encoded.slice(index + 1, index + 3)
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return undefined
      bytes.push(Number.parseInt(hex, 16))
      index += 2
    } else if (char > 0x7e || char < 0x21) {
      return undefined
    } else {
      bytes.push(char)
    }
  }
  if (charset === 'utf-8') {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes))
    } catch {
      return undefined
    }
  }
  if (charset === 'iso-8859-1') return Buffer.from(bytes).toString('latin1')
  return undefined
}

/** Header lines of one part; folded lines, repeated known headers and CR/LF/NUL in values are refused. */
function parsePartHeaders(block: string): ReadonlyMap<string, string> {
  const headers = new Map<string, string>()
  if (block === '') return headers
  for (const line of block.split('\r\n')) {
    if (line.startsWith(' ') || line.startsWith('\t')) throw invalid('a part header is folded')
    const colon = line.indexOf(':')
    if (colon <= 0) throw invalid('a part header line has no name')
    const name = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (!TOKEN.test(name) || UNSAFE_HEADER_VALUE.test(value)) throw invalid('a part header is not valid')
    if (headers.has(name)) throw invalid(`the part header "${name}" is repeated`)
    headers.set(name, value)
  }
  return headers
}

function boundaryOf(contentType: string | null): string {
  if (contentType === null) throw invalid('the request has no Content-Type')
  const parsed = parseParameters(contentType)
  if (parsed.value !== 'multipart/form-data') throw invalid('the Content-Type is not multipart/form-data')
  const boundary = parsed.params.get('boundary')
  if (boundary === undefined || !BOUNDARY.test(boundary)) throw invalid('the boundary is missing or not valid')
  return boundary
}

function limit(name: keyof typeof DEFAULTS, value: number | undefined): number {
  const chosen = value ?? DEFAULTS[name]
  const valid = chosen === Number.POSITIVE_INFINITY ? name === 'maxFileSize' : Number.isInteger(chosen) && chosen >= 0
  if (!valid) throw new RangeError(`parseMultipart: ${name} must be a whole number >= 0.`)
  return chosen
}

/**
 * Parses a `multipart/form-data` request body as it arrives and yields its parts in order.
 *
 * Each file part's `stream` reads from the body on demand: pipe it somewhere before asking for the
 * next part, or it is drained (read and discarded, limits still enforced). Breaking out of the loop
 * cancels the body. Malformed framing, an oversized header block, an unterminated part and every
 * exceeded limit except `maxFileSize` are FCT_E124 (400); a file over `maxFileSize` is FCT_E043 (413).
 * The route's `bodyLimit` still applies (FCT_E043, 413).
 *
 * Options, the Content-Type and the boundary are checked when this is called, before any byte is read.
 *
 * @throws RangeError for an invalid option; FactoriaError FCT_E124 for a malformed body or an exceeded limit; FCT_E043 for a file over `maxFileSize`.
 */
export function parseMultipart(request: Request, options: MultipartOptions = {}): AsyncGenerator<MultipartPart, void, undefined> {
  const limits: Limits = {
    maxFieldSize: limit('maxFieldSize', options.maxFieldSize),
    maxFields: limit('maxFields', options.maxFields),
    maxFileSize: limit('maxFileSize', options.maxFileSize),
    maxFiles: limit('maxFiles', options.maxFiles),
    maxParts: limit('maxParts', options.maxParts),
    maxHeaderSize: limit('maxHeaderSize', options.maxHeaderSize),
  }
  const boundary = boundaryOf(request.headers.get('content-type'))
  if (request.body === null) throw invalid('the request has no body')
  return readParts(request.body, boundary, limits)
}

type Limits = { readonly [K in keyof typeof DEFAULTS]: number }

async function* readParts(body: ReadableStream<Uint8Array>, boundary: string, limits: Limits): AsyncGenerator<MultipartPart, void, undefined> {
  const reader = body.getReader()
  const delimiter = Buffer.from(`\r\n--${boundary}`, 'latin1')
  // A virtual CRLF in front: the first boundary line has none, every later delimiter does.
  let buffer: Buffer = Buffer.from('\r\n', 'latin1')
  let sourceDone = false
  let failure: unknown
  let partEnded = false

  async function fill(): Promise<boolean> {
    if (sourceDone) return false
    let result: Awaited<ReturnType<typeof reader.read>>
    try {
      result = await reader.read()
    } catch (cause) {
      throw isFactoriaError(cause) ? cause : invalid('the body could not be read', {}, cause)
    }
    if (result.done) {
      sourceDone = true
      return false
    }
    const chunk: unknown = result.value
    if (!(chunk instanceof Uint8Array)) throw invalid('the body is not a byte stream')
    const view = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    buffer = buffer.length === 0 ? view : Buffer.concat([buffer, view])
    return true
  }

  async function need(bytes: number, reason: string): Promise<void> {
    while (buffer.length < bytes) if (!(await fill())) throw invalid(reason)
  }

  async function skipPreamble(): Promise<void> {
    for (;;) {
      const at = buffer.indexOf(delimiter)
      // The preamble is bounded by maxHeaderSize however the body is chunked.
      if (at > limits.maxHeaderSize || (at === -1 && buffer.length > limits.maxHeaderSize + delimiter.length)) {
        throw invalid('the body does not start with the boundary')
      }
      if (at !== -1) {
        buffer = buffer.subarray(at + delimiter.length)
        return
      }
      if (!(await fill())) throw invalid('the body does not contain the boundary')
    }
  }

  /** Reads the rest of a boundary line. True when it was the closing boundary (`--`). */
  async function afterDelimiter(): Promise<boolean> {
    await need(2, 'the body ends inside a boundary line')
    if (buffer[0] === 0x2d && buffer[1] === 0x2d) {
      buffer = buffer.subarray(2)
      return true
    }
    for (let padding = 0; ; padding++) {
      await need(1, 'the body ends inside a boundary line')
      if (buffer[0] !== 0x20 && buffer[0] !== 0x09) break
      if (padding >= MAX_PADDING) throw invalid('a boundary line is too long')
      buffer = buffer.subarray(1)
    }
    await need(2, 'the body ends inside a boundary line')
    if (buffer[0] !== 0x0d || buffer[1] !== 0x0a) throw invalid('a boundary is not followed by CRLF')
    buffer = buffer.subarray(2)
    return false
  }

  async function readHeaderBlock(): Promise<string> {
    await need(2, 'a part ends inside its headers')
    if (buffer[0] === 0x0d && buffer[1] === 0x0a) {
      buffer = buffer.subarray(2)
      return ''
    }
    for (;;) {
      const at = buffer.indexOf(HEADER_END)
      if (at !== -1 && at <= limits.maxHeaderSize) {
        const block = new TextDecoder('utf-8').decode(buffer.subarray(0, at))
        buffer = buffer.subarray(at + HEADER_END.length)
        return block
      }
      if (at !== -1 || buffer.length > limits.maxHeaderSize + HEADER_END.length) {
        throw invalid('a part header block is larger than maxHeaderSize', { maxHeaderSize: limits.maxHeaderSize })
      }
      if (!(await fill())) throw invalid('a part ends inside its headers')
    }
  }

  /** The next body bytes of the current part, or null once its closing delimiter was consumed. */
  async function bodyChunk(): Promise<Buffer | null> {
    if (failure !== undefined) throw failure
    if (partEnded) return null
    for (;;) {
      const at = buffer.indexOf(delimiter)
      if (at !== -1) {
        const out = buffer.subarray(0, at)
        buffer = buffer.subarray(at + delimiter.length)
        partEnded = true
        return out.length > 0 ? out : null
      }
      // Keep the tail that could be the start of a delimiter split across chunks.
      const safe = buffer.length - (delimiter.length - 1)
      if (safe > 0) {
        const out = buffer.subarray(0, safe)
        buffer = buffer.subarray(safe)
        return out
      }
      if (!(await fill())) throw invalid('a part is not terminated by the boundary')
    }
  }

  // The file stream and the generator both read body bytes; this keeps their reads in order.
  let queue: Promise<unknown> = Promise.resolve()
  function nextChunk(): Promise<Buffer | null> {
    const run = queue.then(async () => {
      try {
        return await bodyChunk()
      } catch (error) {
        failure ??= error
        throw failure
      }
    })
    queue = run.catch(() => undefined)
    return run
  }

  function openFile(name: string, filename: string, type: string): { readonly part: MultipartFile; finish(): Promise<void> } {
    let size = 0
    let done = false
    let detached = false
    const take = async (): Promise<Buffer | null> => {
      const chunk = await nextChunk()
      if (chunk === null) {
        done = true
        return null
      }
      size += chunk.length
      if (size > limits.maxFileSize) {
        failure ??= new FactoriaError('FCT_E043', `A multipart file is larger than maxFileSize (${limits.maxFileSize} bytes).`, {
          meta: { field: name, maxFileSize: limits.maxFileSize },
          expose: true,
        })
        throw failure
      }
      return chunk
    }
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (detached) {
            controller.error(new Error(`The file stream of field "${name}" was read after the next multipart part was requested.`))
            return
          }
          try {
            const chunk = await take()
            if (chunk === null) controller.close()
            else controller.enqueue(chunk)
          } catch (error) {
            controller.error(error)
          }
        },
      },
      // Nothing is read ahead: a chunk is pulled from the body only when the consumer asks for it.
      { highWaterMark: 0 },
    )
    return {
      part: { kind: 'file', name, filename, type, stream },
      async finish() {
        detached = true
        // `take()` sets `done` when the part's closing delimiter is read.
        for (let chunk = done ? null : await take(); chunk !== null; chunk = await take()) void chunk
      },
    }
  }

  async function drainEpilogue(): Promise<void> {
    let extra = buffer.length
    buffer = EMPTY
    while (extra <= limits.maxHeaderSize && (await fill())) {
      extra += buffer.length
      buffer = EMPTY
    }
    if (!sourceDone) await reader.cancel().catch(() => undefined)
  }

  let parts = 0
  let fields = 0
  let files = 0
  let closed = false
  try {
    await skipPreamble()
    for (;;) {
      if (await afterDelimiter()) {
        closed = true
        await drainEpilogue()
        return
      }
      const headers = parsePartHeaders(await readHeaderBlock())
      if (++parts > limits.maxParts) throw invalid('the body has more parts than maxParts', { maxParts: limits.maxParts })
      const disposition = headers.get('content-disposition')
      if (disposition === undefined) throw invalid('a part has no Content-Disposition')
      const parsed = parseParameters(disposition)
      const name = parsed.params.get('name')
      if (parsed.value !== 'form-data' || name === undefined) throw invalid('a part is not form-data with a name')
      const type = (headers.get('content-type') ?? '').toLowerCase()
      const extended = parsed.params.get('filename*')
      const rawFilename = (extended === undefined ? undefined : decodeExtendedValue(extended)) ?? parsed.params.get('filename')
      partEnded = false

      if (rawFilename === undefined && extended === undefined) {
        if (++fields > limits.maxFields) throw invalid('the body has more fields than maxFields', { maxFields: limits.maxFields })
        const chunks: Buffer[] = []
        let size = 0
        for (let chunk = await nextChunk(); chunk !== null; chunk = await nextChunk()) {
          size += chunk.length
          if (size > limits.maxFieldSize) throw invalid('a field is larger than maxFieldSize', { field: name, maxFieldSize: limits.maxFieldSize })
          chunks.push(chunk)
        }
        yield { kind: 'field', name, value: new TextDecoder('utf-8').decode(Buffer.concat(chunks)), type: type === '' ? 'text/plain' : type }
        continue
      }

      if (++files > limits.maxFiles) throw invalid('the body has more files than maxFiles', { maxFiles: limits.maxFiles })
      const file = openFile(name, displayFilename(rawFilename ?? ''), type === '' ? 'application/octet-stream' : type)
      yield file.part
      await file.finish()
    }
  } finally {
    if (closed) reader.releaseLock()
    else await reader.cancel().catch(() => undefined)
  }
}
