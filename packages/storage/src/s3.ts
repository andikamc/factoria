import { createHash } from 'node:crypto'
import { createReadStream } from '@factoria-js/support/fs'
import { readFile, stat } from '@factoria-js/support/fs/promises'
import { request as httpRequest } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import type { FileContents, FileStat, ListEntry, ListOptions, PutOptions, S3Disk, S3DiskOptions, SetVisibilityOptions } from './contracts.ts'
import { directoryKey } from './local.ts'
import { keyUnder, normalizePath } from './paths.ts'
import { EMPTY_PAYLOAD_SHA256, encodeRfc3986, presignUrl, sha256Hex, signRequest } from './sigv4.ts'

const MIB = 1024 * 1024
const MIN_PART_SIZE = 5 * MIB
const MAX_PART_SIZE = 5 * 1024 * MIB
const MAX_PARTS = 10_000
const DEFAULT_PART_SIZE = 8 * MIB
const DEFAULT_CONCURRENCY = 4
const DEFAULT_TIMEOUT_MS = 30_000

const notFound = (path: string): FactoriaError => new FactoriaError('FCT_E105', `File not found: ${path}.`, { meta: { path } })

async function failed(response: Response, method: string, key: string): Promise<never> {
  await response.body?.cancel()
  throw new FactoriaError('FCT_E107', `Storage request failed: ${method} ${key} answered ${response.status}.`, { meta: { method, key, status: response.status } })
}

const xmlEscape = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const xmlUnescape = (value: string): string =>
  value.replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')

/** The text of the first `<tag>` element, or `undefined`. Enough for the flat S3 responses read here. */
function xmlText(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)
  return match?.[1] === undefined ? undefined : xmlUnescape(match[1])
}

/** The object headers both a single PUT and CreateMultipartUpload accept. */
function objectHeaders(options: PutOptions): Record<string, string> {
  const headers: Record<string, string> = {}
  if (options.contentType !== undefined) headers['content-type'] = options.contentType
  if (options.contentDisposition !== undefined) headers['content-disposition'] = options.contentDisposition
  if (options.cacheControl !== undefined) headers['cache-control'] = options.cacheControl
  if (options.visibility !== undefined) headers['x-amz-acl'] = options.visibility === 'public' ? 'public-read' : 'private'
  return headers
}

/** Refuses a value that would splice another header into the request, before any I/O happens. */
function assertPutOptions(key: string, options: PutOptions): void {
  for (const [name, value] of [
    ['contentType', options.contentType],
    ['contentDisposition', options.contentDisposition],
    ['cacheControl', options.cacheControl],
  ] as const) {
    // oxlint-disable-next-line no-control-regex
    if (value !== undefined && /[\r\n\u0000]/.test(value)) {
      throw new FactoriaError('FCT_E104', `Unsafe ${name}: it contains a line break.`, { meta: { reason: 'header-injection', option: name, key } })
    }
  }
}

function throwIfAborted(error: FactoriaError | undefined): void {
  if (error !== undefined) throw error
}

/** The FCT_E125 for a write the caller stopped, or undefined when the signal has not fired. */
function abortError(signal: AbortSignal | undefined, key: string): FactoriaError | undefined {
  if (signal?.aborted !== true) return undefined
  return new FactoriaError('FCT_E125', `Multipart upload failed: ${key}: the caller aborted the upload.`, { meta: { key, step: 'Upload', reason: 'aborted' }, cause: signal.reason })
}

function positiveInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`s3(): ${name} must be a whole number between ${min} and ${max}.`)
  return value
}

/** `publicUrl` without trailing slashes, after checking it is an absolute http(s) URL with no query or fragment. */
function publicBaseOf(value: string): string {
  let parsed: URL | undefined
  try {
    parsed = new URL(value)
  } catch {
    parsed = undefined
  }
  if (parsed === undefined || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.search !== '' || parsed.hash !== '') {
    throw new RangeError('s3(): publicUrl must be an absolute http or https URL without a query or fragment.')
  }
  return value.replace(/\/+$/, '')
}

/**
 * Reads `stream` into parts of exactly `size` bytes (the last may be shorter). Each part is one
 * allocation; source chunks are released once copied, so at most one part is being filled at a time.
 */
async function* partsOf(stream: ReadableStream<Uint8Array>, size: number): AsyncGenerator<Uint8Array, void, undefined> {
  const reader = stream.getReader()
  let finished = false
  try {
    let part = new Uint8Array(size)
    let filled = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      let offset = 0
      while (offset < value.byteLength) {
        const take = Math.min(size - filled, value.byteLength - offset)
        part.set(value.subarray(offset, offset + take), filled)
        filled += take
        offset += take
        if (filled === size) {
          yield part
          part = new Uint8Array(size)
          filled = 0
        }
      }
    }
    finished = true
    if (filled > 0) yield part.subarray(0, filled)
  } finally {
    if (finished) reader.releaseLock()
    else await reader.cancel().catch(() => undefined)
  }
}

/**
 * Sends a request with `node:http(s)` and returns a Fetch `Response`. Used by default for bodies:
 * measured on Node 26, `fetch()` holds about three extra copies of a request body until it is
 * collected (≈ 25 MiB per 8 MiB part), while `node:http` writes the caller's bytes directly, so a
 * multipart upload stays near `partSize × (concurrency + 1)`. Redirects are not followed, as with
 * `redirect: 'error'`.
 */
function nodeFetch(url: URL, init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: Uint8Array; readonly timeoutMs: number; readonly signal?: AbortSignal }): Promise<Response> {
  const send = url.protocol === 'https:' ? httpsRequest : url.protocol === 'http:' ? httpRequest : undefined
  if (send === undefined) return Promise.reject(new TypeError(`Unsupported S3 endpoint protocol: ${url.protocol}`))
  const headers: Record<string, string | number> = { ...init.headers }
  if (init.body !== undefined) headers['content-length'] = init.body.byteLength
  let answered = false
  let reused = false
  return new Promise<Response>((resolve, reject) => {
    // `timeout` is the socket idle timeout: it covers a connection that never opens, a server that
    // never answers, and a response body that stops flowing. On expiry the request is destroyed, which
    // errors both the request (rejecting here) and a response body already handed out.
    const request = send(url, { method: init.method, headers, timeout: init.timeoutMs, ...(init.signal === undefined ? {} : { signal: init.signal }) }, (message: IncomingMessage) => {
      answered = true
      const status = message.statusCode ?? 0
      if (status >= 300 && status < 400) {
        message.resume()
        reject(new TypeError(`The S3 endpoint answered a redirect (${status}); redirects are not followed.`))
        return
      }
      const responseHeaders = new Headers()
      for (const [name, value] of Object.entries(message.headers)) {
        if (value === undefined) continue
        for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(name, item)
      }
      // HEAD and 204/304 have no body; a Response refuses one for those statuses.
      const empty = init.method === 'HEAD' || status === 204 || status === 304
      if (empty) message.resume()
      const body = empty ? null : (Readable.toWeb(message) as ReadableStream<Uint8Array>)
      resolve(new Response(body, { status, headers: responseHeaders }))
    })
    // A kept-alive socket the server closed while idle fails the next request before it reaches the server.
    request.on('socket', (socket) => {
      reused = (request as unknown as { reusedSocket?: boolean }).reusedSocket === true || socket.readyState === 'open'
    })
    request.on('timeout', () => {
      request.destroy(new Error(`The S3 endpoint did not answer within ${init.timeoutMs} ms (connect or idle timeout).`))
    })
    request.on('error', (error: Error & { code?: string }) => {
      if (!answered && reused && (error.code === 'ECONNRESET' || error.code === 'EPIPE')) Object.assign(error, { staleSocket: true })
      reject(error)
    })
    request.end(init.body)
  })
}

/** True for a request that failed on a reused kept-alive socket before any response: it never reached S3. */
function failedOnStaleSocket(error: unknown): boolean {
  return (error as { staleSocket?: unknown } | undefined)?.staleSocket === true
}

/** Parts of a byte array, as views: no copy. */
function* slicesOf(bytes: Uint8Array, size: number): Generator<Uint8Array, void, undefined> {
  for (let offset = 0; offset < bytes.byteLength; offset += size) yield bytes.subarray(offset, Math.min(offset + size, bytes.byteLength))
}

/**
 * An S3-compatible disk (AWS, MinIO, R2, …) that signs requests itself with SigV4.
 * Small bodies of known length go in one signed `PUT`. Streams and large bodies go as a multipart
 * upload whose parts are each signed with their own SHA-256, so memory stays at about
 * `partSize × (concurrency + 1)` whatever the file size. A failed multipart upload is aborted (FCT_E125).
 */
export function s3(options: S3DiskOptions): S3Disk {
  const credentials = { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey, ...(options.sessionToken === undefined ? {} : { sessionToken: options.sessionToken }), region: options.region, service: 's3' }
  const send = options.fetch ?? fetch
  const now = options.now ?? (() => new Date())
  const base = new URL(options.endpoint ?? `https://s3.${options.region}.amazonaws.com`)
  const pathStyle = options.forcePathStyle === true
  const partSize = positiveInteger('partSize', options.partSize ?? DEFAULT_PART_SIZE, MIN_PART_SIZE, MAX_PART_SIZE)
  const concurrency = positiveInteger('concurrency', options.concurrency ?? DEFAULT_CONCURRENCY, 1, 64)
  const threshold = positiveInteger('multipartThreshold', options.multipartThreshold ?? partSize, 0, MAX_PART_SIZE)
  const timeoutMs = positiveInteger('timeoutMs', options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1, 3_600_000)
  const publicBase = options.publicUrl === undefined ? undefined : publicBaseOf(options.publicUrl)

  /** The object URL: `endpoint/bucket/key` (path style) or `bucket.endpoint/key`. */
  function objectUrl(key: string): URL {
    const encodedKey = key.split('/').map((segment) => encodeRfc3986(segment)).join('/')
    const prefix = base.pathname.replace(/\/+$/, '')
    if (pathStyle) return new URL(`${base.origin}${prefix}/${encodeRfc3986(options.bucket)}/${encodedKey}`)
    return new URL(`${base.protocol}//${options.bucket}.${base.host}${prefix}/${encodedKey}`)
  }
  /** `objectUrl` without its key and trailing slash: the base `keyFromUrl` reads back from. */
  const basePrefix = base.pathname.replace(/\/+$/, '')
  const pathStyleBase = `${base.origin}${basePrefix}/${encodeRfc3986(options.bucket)}`
  const virtualHostedBase = `${base.protocol}//${options.bucket}.${base.host}${basePrefix}`
  const objectBase = pathStyle ? pathStyleBase : virtualHostedBase

  /**
   * Sends one signed request. It is bounded by `timeoutMs` (connect + idle socket timeout on the
   * built-in transport; a whole-request `AbortSignal.timeout` with a custom `fetch`, which has no
   * idle timeout), and by `signal`, which a multipart upload aborts to stop its other parts at once.
   */
  async function call(method: string, key: string, body?: Uint8Array, extra: Record<string, string> = {}, query: Record<string, string> = {}, signal?: AbortSignal): Promise<Response> {
    const url = objectUrl(key)
    // `?uploads` is sent as `uploads=`: S3 and MinIO accept both, and the canonical query is `uploads=`.
    if (Object.keys(query).length > 0) url.search = Object.entries(query).map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`).join('&')
    const payloadHash = body === undefined ? EMPTY_PAYLOAD_SHA256 : sha256Hex(body)
    const signed = signRequest({ method, url, headers: extra, payloadHash, date: now(), credentials })
    const headers = { ...extra, ...signed.headers, authorization: signed.authorization }
    try {
      signal?.throwIfAborted()
      if (options.fetch === undefined) {
        const init = { method, headers, timeoutMs, ...(body === undefined ? {} : { body }), ...(signal === undefined ? {} : { signal }) }
        try {
          return await nodeFetch(url, init)
        } catch (error) {
          // Once, and only when the request died on a kept-alive socket the server had already closed,
          // before any answer: it never reached S3, so sending it again on a fresh socket is safe.
          if (!failedOnStaleSocket(error) || signal?.aborted === true) throw error
          return await nodeFetch(url, init)
        }
      }
      const bounded = signal === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      return await send(url, { method, headers, ...(body === undefined ? {} : { body: body as Uint8Array<ArrayBuffer> }), redirect: 'error', signal: bounded })
    } catch (cause) {
      // The socket-level reason (ECONNRESET, a timeout, …) in the message: problem details carry the
      // message but not the cause, so without it a failure on a CI runner or in production says nothing.
      const code = (cause as { code?: unknown } | undefined)?.code
      const reason = typeof code === 'string' ? code : cause instanceof Error ? cause.message : String(cause)
      throw new FactoriaError('FCT_E107', `Storage request failed: ${method} ${key} (${reason}).`, { meta: { method, key, reason }, cause })
    }
  }


  async function putOnce(key: string, body: Uint8Array, putOptions: PutOptions): Promise<void> {
    throwIfAborted(abortError(putOptions.signal, key))
    const response = await call('PUT', key, body, objectHeaders(putOptions), {}, putOptions.signal)
    if (!response.ok) await failed(response, 'PUT', key)
    await response.body?.cancel()
  }

  /**
   * CreateMultipartUpload → UploadPart (each part signed with its own SHA-256, at most `concurrency`
   * in flight) → CompleteMultipartUpload. Any failure sends AbortMultipartUpload and throws FCT_E125,
   * so no partial object and no dangling upload remain.
   */
  async function putMultipart(key: string, parts: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, putOptions: PutOptions): Promise<void> {
    throwIfAborted(abortError(putOptions.signal, key))
    const created = await call('POST', key, undefined, objectHeaders(putOptions), { uploads: '' }, putOptions.signal)
    if (putOptions.signal?.aborted === true) await multipartFailed(key, undefined, undefined, 'CreateMultipartUpload', abortError(putOptions.signal, key))
    if (!created.ok) await multipartFailed(key, undefined, created, 'CreateMultipartUpload')
    const uploadId = xmlText(await created.text(), 'UploadId')
    if (uploadId === undefined) throw new FactoriaError('FCT_E125', `Multipart upload failed: ${key}: CreateMultipartUpload answered without an UploadId.`, { meta: { key, step: 'CreateMultipartUpload' } })

    const etags: string[] = []
    const inFlight = new Set<Promise<void>>()
    let firstError: unknown
    let step = 'UploadPart'
    // The first failure (a timed-out part, an error, a broken source) cancels every other part in
    // flight at once, so the abort below is not delayed by parts that would only time out too.
    // The caller's signal and this controller share one job: the caller's abort stops every part in
    // flight, and the first part failure stops the rest. The caller's abort is also the whole signal
    // for CompleteMultipartUpload, which must not start, or must stop, when the caller has given up.
    const cancelParts = new AbortController()
    const stopParts = () => cancelParts.abort(putOptions.signal?.reason)
    putOptions.signal?.addEventListener('abort', stopParts, { once: true })
    const uploadSignal = putOptions.signal === undefined ? cancelParts.signal : AbortSignal.any([putOptions.signal, cancelParts.signal])
    /**
     * One part, sent once, or twice when the first attempt died on the network before S3 answered (a
     * connection reset, a socket error, a timeout): the part was never stored, and parts are idempotent
     * by number, so sending the same bytes again is safe. A refusal by S3 (a 4xx or 5xx that reached
     * it) is not retried and fails the upload.
     */
    const uploadPart = async (number: number, body: Uint8Array): Promise<void> => {
      const sendPart = async (): Promise<Response> => {
        const response = await call('PUT', key, body, {}, { partNumber: String(number), uploadId }, uploadSignal)
        if (!response.ok) await failed(response, `UploadPart ${number}`, key)
        return response
      }
      let response: Response
      try {
        response = await sendPart()
      } catch (cause) {
        // Retried once, and only when the failure came from the transport, not from S3. A part that was
        // cancelled because another part failed (cancelParts) or because the caller aborted must not be
        // sent again: that abort is the whole point.
        // Only a connection that never produced an answer is retried: `meta.reason` is the socket code.
        if (!isFactoriaError(cause) || cause.code !== 'FCT_E107' || typeof cause.meta.reason !== 'string' || uploadSignal.aborted || putOptions.signal?.aborted === true) throw cause
        response = await sendPart()
      }
      const etag = response.headers.get('etag')
      await response.body?.cancel()
      if (etag === null) throw new FactoriaError('FCT_E107', `Storage request failed: UploadPart ${number} ${key} answered without an ETag.`, { meta: { key, part: number } })
      etags[number - 1] = etag
    }
    try {
      let number = 0
      for await (const part of parts) {
        if (firstError !== undefined) break
        number++
        if (number > MAX_PARTS) throw new FactoriaError('FCT_E125', `Multipart upload failed: ${key} needs more than ${MAX_PARTS} parts; raise partSize.`, { meta: { key, partSize } })
        const running: Promise<void> = uploadPart(number, part).then(
          () => void inFlight.delete(running),
          (error: unknown) => {
            inFlight.delete(running)
            if (firstError === undefined) {
              firstError = error
              cancelParts.abort(error)
            }
          },
        )
        inFlight.add(running)
        // Backpressure: the next part is read from the source only when a slot is free. A finished
        // part removes itself from `inFlight` (and may set `firstError`) before the race settles.
        while (inFlight.size >= concurrency) {
          await Promise.race(inFlight)
          if (firstError !== undefined) break
        }
      }
      await Promise.all(inFlight)
      if (firstError !== undefined) throw firstError
      if (number === 0) {
        // An empty stream: S3 needs at least one part; an empty last part is allowed.
        await uploadPart(1, new Uint8Array(0))
      }
      step = 'CompleteMultipartUpload'
      const manifest = `<CompleteMultipartUpload>${etags.map((etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${xmlEscape(etag)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`
      const completed = await call('POST', key, new TextEncoder().encode(manifest), { 'content-type': 'application/xml' }, { uploadId }, putOptions.signal)
      // CompleteMultipartUpload can answer 200 with an <Error> body when it fails late.
      const answer = completed.ok ? await completed.text() : ''
      if (!completed.ok) await failed(completed, 'CompleteMultipartUpload', key)
      if (answer.includes('<Error>')) {
        throw new FactoriaError('FCT_E107', `Storage request failed: CompleteMultipartUpload ${key}: ${xmlText(answer, 'Code') ?? 'error'}.`, { meta: { key } })
      }
    } catch (error) {
      await Promise.allSettled(inFlight)
      await multipartFailed(key, uploadId, undefined, step, putOptions.signal?.aborted === true ? abortError(putOptions.signal, key) : error)
    } finally {
      putOptions.signal?.removeEventListener('abort', stopParts)
    }
  }

  /**
   * Aborts the upload (when one was created) and throws FCT_E125 with the original error as cause.
   * A client error raised by the source stream itself (a FactoriaError below 500, e.g. FCT_E124 for an
   * over-limit upload) is rethrown unchanged after the abort: it is the client's fault, not storage's.
   */
  async function multipartFailed(key: string, uploadId: string | undefined, response: Response | undefined, step: string, cause?: unknown): Promise<never> {
    let status: number | undefined
    if (response !== undefined) {
      status = response.status
      await response.body?.cancel()
    }
    let aborted = uploadId === undefined
    if (uploadId !== undefined) {
      try {
        const answer = await call('DELETE', key, undefined, {}, { uploadId })
        await answer.body?.cancel()
        aborted = answer.ok || answer.status === 404
      } catch {
        aborted = false
      }
    }
    if (isFactoriaError(cause) && cause.status < 500 && aborted) throw cause
    const reason = cause instanceof Error ? cause.message : status === undefined ? 'unknown error' : `${step} answered ${status}`
    throw new FactoriaError('FCT_E125', `Multipart upload failed: ${key}: ${reason}${aborted ? '' : ' (AbortMultipartUpload also failed; the bucket may keep the parts until a lifecycle rule removes them)'}.`, {
      meta: { key, step, aborted, ...(isFactoriaError(cause) && cause.meta.reason !== undefined ? { reason: cause.meta.reason } : {}), ...(status === undefined ? {} : { status }) },
      ...(cause === undefined ? {} : { cause }),
    })
  }

  /** Sends a body of known length, choosing one PUT or a multipart upload by size. */
  async function putBytes(key: string, body: Uint8Array, putOptions: PutOptions): Promise<void> {
    if (body.byteLength <= threshold) return putOnce(key, body, putOptions)
    return putMultipart(key, slicesOf(body, partSize), putOptions)
  }

  /**
   * A stream of unknown length: the first part decides. When the whole stream fits in one part (up to
   * `threshold`), it goes in one PUT; otherwise the parts already read start a multipart upload.
   */
  async function putStream(key: string, stream: ReadableStream<Uint8Array>, putOptions: PutOptions): Promise<void> {
    throwIfAborted(abortError(putOptions.signal, key))
    const parts = partsOf(stream, partSize)
    const first = await parts.next()
    if (first.done === true) return putOnce(key, new Uint8Array(0), putOptions)
    const second = await parts.next()
    if (second.done === true && first.value.byteLength <= threshold) return putOnce(key, first.value, putOptions)
    // The two parts read ahead are handed over once and then dropped, so they are not kept alive
    // by this closure for the rest of the upload.
    let ahead: Uint8Array[] = second.done === true ? [first.value] : [first.value, second.value]
    const more = second.done !== true
    async function* all(): AsyncGenerator<Uint8Array, void, undefined> {
      const held = ahead
      ahead = []
      while (held.length > 0) yield held.shift() as Uint8Array
      if (more) yield* parts
    }
    return putMultipart(key, all(), putOptions)
  }

  const disk: S3Disk = {
    visibility: 'private',

    async put(path: string, contents: FileContents, putOptions: PutOptions = {}): Promise<void> {
      const key = normalizePath(path)
      assertPutOptions(key, putOptions)
      if (typeof contents === 'string') return putBytes(key, new TextEncoder().encode(contents), putOptions)
      if (contents instanceof Uint8Array) return putBytes(key, contents, putOptions)
      return putStream(key, contents, putOptions)
    },

    async putFile(path: string, localFilePath: string, putOptions: PutOptions = {}): Promise<void> {
      const key = normalizePath(path)
      assertPutOptions(key, putOptions)
      throwIfAborted(abortError(putOptions.signal, key))
      const info = await stat(localFilePath)
      if (!info.isFile()) throw new FactoriaError('FCT_E105', `Not a file: ${localFilePath}.`, { meta: { path: localFilePath } })
      if (info.size <= threshold) return putOnce(key, new Uint8Array(await readFile(localFilePath)), putOptions)
      const stream = Readable.toWeb(createReadStream(localFilePath, { highWaterMark: 1024 * 1024 })) as ReadableStream<Uint8Array>
      return putMultipart(key, partsOf(stream, partSize), putOptions)
    },

    async get(path: string): Promise<Uint8Array> {
      const key = normalizePath(path)
      const response = await call('GET', key)
      if (response.status === 404) {
        await response.body?.cancel()
        throw new FactoriaError('FCT_E105', `File not found: ${key}.`, { meta: { path: key } })
      }
      if (!response.ok) await failed(response, 'GET', key)
      return new Uint8Array(await response.arrayBuffer())
    },

    async stream(path: string): Promise<ReadableStream<Uint8Array>> {
      const key = normalizePath(path)
      const response = await call('GET', key)
      if (response.status === 404) {
        await response.body?.cancel()
        throw new FactoriaError('FCT_E105', `File not found: ${key}.`, { meta: { path: key } })
      }
      if (!response.ok) await failed(response, 'GET', key)
      return response.body ?? new ReadableStream<Uint8Array>({ start: (controller) => controller.close() })
    },

    async exists(path: string): Promise<boolean> {
      const key = normalizePath(path)
      const response = await call('HEAD', key)
      if (response.status === 404) return false
      if (!response.ok) await failed(response, 'HEAD', key)
      return true
    },

    async delete(path: string): Promise<void> {
      const key = normalizePath(path)
      const response = await call('DELETE', key)
      if (!response.ok && response.status !== 404) await failed(response, 'DELETE', key)
      await response.body?.cancel()
    },

    url(path: string): string {
      const key = normalizePath(path)
      if (publicBase !== undefined) return `${publicBase}/${key.split('/').map((segment) => encodeRfc3986(segment)).join('/')}`
      return objectUrl(key).href
    },

    keyFromUrl(url: string): string | undefined {
      const bases = publicBase !== undefined ? [publicBase, pathStyleBase, virtualHostedBase] : [objectBase]
      for (const candidate of bases) {
        const key = keyUnder(url, candidate, (segment) => encodeRfc3986(segment))
        if (key !== undefined) return key
      }
      return undefined
    },

    async temporaryUrl(path: string, expiresInSeconds: number): Promise<string> {
      return presignUrl({ method: 'GET', url: objectUrl(normalizePath(path)), expiresInSeconds, date: now(), credentials }).url
    },

    async temporaryUploadUrl(path: string, expiresInSeconds: number, uploadOptions: { readonly contentType?: string } = {}): Promise<{ url: string; headers: Record<string, string> }> {
      const key = normalizePath(path)
      const headers: Record<string, string> = uploadOptions.contentType === undefined ? {} : { 'content-type': uploadOptions.contentType }
      const url = presignUrl({ method: 'PUT', url: objectUrl(key), expiresInSeconds, date: now(), credentials, headers }).url
      return { url, headers }
    },

    async copy(from: string, to: string, copyOptions: { readonly visibility?: 'public' | 'private' } = {}): Promise<void> {
      const source = normalizePath(from)
      const target = normalizePath(to)
      const copySource = `/${options.bucket}/${source.split('/').map((segment) => encodeRfc3986(segment)).join('/')}`
      const headers: Record<string, string> = { 'x-amz-copy-source': copySource }
      if (copyOptions.visibility !== undefined) headers['x-amz-acl'] = copyOptions.visibility === 'public' ? 'public-read' : 'private'
      const response = await call('PUT', target, undefined, headers)
      if (response.status === 404) {
        await response.body?.cancel()
        throw notFound(source)
      }
      if (!response.ok) await failed(response, 'CopyObject', target)
      // CopyObject can answer 200 with an <Error> body when the copy fails after the headers were sent.
      const answer = await response.text()
      if (answer.includes('<Error>')) {
        throw new FactoriaError('FCT_E107', `Storage request failed: CopyObject ${target}: ${xmlText(answer, 'Code') ?? 'error'}.`, { meta: { method: 'CopyObject', key: target } })
      }
    },

    async move(from: string, to: string, moveOptions: { readonly visibility?: 'public' | 'private' } = {}): Promise<void> {
      await disk.copy(from, to, moveOptions)
      await disk.delete(from)
    },

    async stat(path: string): Promise<FileStat> {
      const key = normalizePath(path)
      const response = await call('HEAD', key)
      if (response.status === 404) {
        await response.body?.cancel()
        throw notFound(key)
      }
      if (!response.ok) await failed(response, 'HEAD', key)
      await response.body?.cancel()
      const contentType = response.headers.get('content-type') ?? undefined
      return {
        size: Number(response.headers.get('content-length') ?? 0),
        lastModified: new Date(response.headers.get('last-modified') ?? 0),
        ...(contentType === undefined ? {} : { contentType }),
      }
    },

    async *list(directory: string, listOptions: ListOptions = {}): AsyncGenerator<ListEntry, void, undefined> {
      const prefix = directoryKey(directory)
      const listPrefix = prefix === '' ? '' : `${prefix}/`
      const recursive = listOptions.recursive === true
      const signal = listOptions.signal
      const seenDirectories = new Set<string>()
      let token: string | undefined
      do {
        const query: Record<string, string> = { 'list-type': '2' }
        if (listPrefix !== '') query.prefix = listPrefix
        if (!recursive) query.delimiter = '/'
        if (token !== undefined) query['continuation-token'] = token
        throwIfAborted(abortError(signal, listPrefix))
        const response = await call('GET', '', undefined, {}, query, signal)
        if (!response.ok) await failed(response, 'ListObjectsV2', listPrefix)
        const xml = await response.text()
        for (const [, rawPrefix] of xml.matchAll(/<CommonPrefixes><Prefix>([^<]*)<\/Prefix><\/CommonPrefixes>/g)) {
          const path = xmlUnescape(rawPrefix ?? '').slice(listPrefix.length).replace(/\/$/, '')
          if (path !== '' && !seenDirectories.has(path)) {
            seenDirectories.add(path)
            yield { path: listPrefix + path, type: 'directory' }
          }
        }
        for (const [, rawKey] of xml.matchAll(/<Contents><Key>([^<]*)<\/Key>/g)) {
          const full = xmlUnescape(rawKey ?? '')
          if (full === listPrefix || full === '') continue // the folder marker of the directory itself
          if (full.endsWith('/')) {
            // A folder marker below the listed directory: it stands for a directory, not a file.
            const dirPath = full.replace(/\/+$/, '')
            if (recursive && dirPath !== prefix && !seenDirectories.has(dirPath)) {
              seenDirectories.add(dirPath)
              yield { path: dirPath, type: 'directory' }
            }
            continue
          }
          if (recursive) {
            // Each intermediate directory of a recursive listing is emitted once, before its first file.
            // Only directories below the listed one: the listed directory is the caller's own argument.
            const parts = full.split('/')
            const first = prefix === '' ? 1 : prefix.split('/').length + 1
            for (let depth = first; depth < parts.length; depth++) {
              const dirPath = parts.slice(0, depth).join('/')
              if (!seenDirectories.has(dirPath)) {
                seenDirectories.add(dirPath)
                yield { path: dirPath, type: 'directory' }
              }
            }
          }
          yield { path: full, type: 'file' }
        }
        token = xmlText(xml, 'IsTruncated') === 'true' ? xmlText(xml, 'NextContinuationToken') : undefined
        if (xmlText(xml, 'IsTruncated') === 'true' && token === undefined) {
          throw new FactoriaError('FCT_E107', 'Storage request failed: ListObjectsV2 is truncated without a NextContinuationToken.', { meta: { method: 'ListObjectsV2' } })
        }
      } while (token !== undefined)
    },

    async deleteDirectory(directory: string): Promise<void> {
      const prefix = directoryKey(directory)
      if (prefix === '') throw new FactoriaError('FCT_E104', 'Refusing to delete the disk root.', { meta: { reason: 'root' } })
      const keys: string[] = []
      for await (const entry of disk.list(prefix, { recursive: true })) if (entry.type === 'file') keys.push(entry.path)
      for (let start = 0; start < keys.length; start += 1000) await deleteKeys(keys.slice(start, start + 1000))
    },

    async makeDirectory(directory: string): Promise<void> {
      directoryKey(directory) // validates the path; S3 has no directories, so nothing is created
    },

    async getVisibility(path: string): Promise<'public' | 'private'> {
      const key = normalizePath(path)
      const response = await call('GET', key, undefined, {}, { acl: '' })
      if (response.status === 404) {
        await response.body?.cancel()
        throw notFound(key)
      }
      if (!response.ok) await failed(response, 'GetObjectAcl', key)
      const xml = await response.text()
      const publicRead = [...xml.matchAll(/<Grant>([\s\S]*?)<\/Grant>/g)].some(
        ([, grant]) => grant?.includes('<URI>http://acs.amazonaws.com/groups/global/AllUsers</URI>') === true && /<Permission>(READ|FULL_CONTROL)<\/Permission>/.test(grant),
      )
      return publicRead ? 'public' : 'private'
    },

    async setVisibility(path: string, value: 'public' | 'private', setOptions: SetVisibilityOptions = {}): Promise<void> {
      const key = normalizePath(path)
      const response = await call('PUT', key, new Uint8Array(0), { 'x-amz-acl': value === 'public' ? 'public-read' : 'private' }, { acl: '' }, setOptions.signal)
      if (response.status === 404) {
        await response.body?.cancel()
        throw notFound(key)
      }
      if (!response.ok) await failed(response, 'PutObjectAcl', key)
      await response.body?.cancel()
    },
  }

  /** DeleteObjects for up to 1000 keys: `Quiet` answers only the failures, and any `<Error>` fails the call with FCT_E107. */
  async function deleteKeys(keys: readonly string[]): Promise<void> {
    const body = new TextEncoder().encode(`<Delete><Quiet>true</Quiet>${keys.map((key) => `<Object><Key>${xmlEscape(key)}</Key></Object>`).join('')}</Delete>`)
    const md5 = createHash('md5').update(body).digest('base64')
    const response = await call('POST', '', body, { 'content-md5': md5, 'content-type': 'application/xml' }, { delete: '' })
    if (!response.ok) await failed(response, 'DeleteObjects', keys[0] ?? '')
    const answer = await response.text()
    if (answer.includes('<Error>')) {
      const failedKeys = [...answer.matchAll(/<Error><Key>([^<]*)<\/Key>/g)].map(([, key]) => xmlUnescape(key ?? ''))
      throw new FactoriaError('FCT_E107', `Storage request failed: DeleteObjects could not delete ${failedKeys.length} key(s).`, { meta: { method: 'DeleteObjects', failed: failedKeys } })
    }
  }

  return disk
}
