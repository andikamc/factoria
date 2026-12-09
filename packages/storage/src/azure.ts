import { createReadStream } from '@factoria-js/support/fs'
import { readFile, stat } from '@factoria-js/support/fs/promises'
import { request as httpRequest } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import { FactoriaError } from '@factoria-js/core'
import type { FileStat, ListEntry, ListOptions, PutOptions } from './contracts.ts'
import { directoryKey } from './local.ts'
import { normalizePath } from './paths.ts'

const MIB = 1024 * 1024
const DEFAULT_BLOCK_SIZE = 8 * MIB
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_BLOCK_SIZE = 4000 * MIB
const MAX_BLOCKS = 50_000
const API_VERSION = '2021-08-06'

type Query = Readonly<Record<string, string>>
export interface AzureDiskOptions {
  /** Storage account name. When supplied, endpoint defaults to its Azure Blob endpoint. */
  readonly account?: string
  /** Blob service endpoint (or DFS service endpoint in `dfs` mode); required without `account`. */
  readonly endpoint?: string
  /** Storage mode. Defaults to `blob`; use `dfs` for an ADLS Gen2 hierarchical namespace. */
  readonly mode?: 'blob' | 'dfs'
  /** Azure container name. */
  readonly container: string
  /** Container SAS query string, with or without a leading `?`. */
  readonly sas: string
  /** Optional path prefix stored under the container. */
  readonly prefix?: string
  /** Per-request timeout in milliseconds. Defaults to 30 seconds. */
  readonly timeoutMs?: number
  /** Retry count for network errors, 408, 429 and 5xx responses. Defaults to 2. */
  readonly retries?: number
  /** Bytes per block upload. Defaults to 8 MiB. */
  readonly blockSize?: number
}

export interface AzureFileStat extends FileStat {
  readonly etag?: string
}

/** Azure Blob supports the common storage operations, but not visibility or temporary URL APIs. */
export type AzureDisk = Omit<import('./contracts.ts').FullDisk, 'stat' | 'temporaryUrl' | 'makeDirectory' | 'getVisibility' | 'setVisibility' | 'delete'> & {
  stat(path: string): Promise<AzureFileStat>
  /** Deletes the file. `signal` cancels the request; an aborted delete rejects with FCT_E125 and is not retried. */
  delete(path: string, options?: { readonly signal?: AbortSignal }): Promise<void>
}

function invalidOptions(message: string): never {
  throw new FactoriaError('FCT_E104', `azure(): ${message}`, { meta: { reason: 'invalid-options' } })
}

function positiveInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) invalidOptions(`${name} must be a whole number between ${min} and ${max}.`)
  return value
}

function encodeSegment(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** URLs used in errors are always stripped of query data, including the SAS. */
function safeUrl(value: URL): string {
  const safe = new URL(value)
  safe.search = ''
  safe.hash = ''
  return safe.href
}

/** `x-ms-error-code` names the Azure failure (for example `BlobNotFound`); it never carries the SAS. */
function errorForStatus(method: string, url: URL, status: number, key: string, errorCode: string | null): FactoriaError {
  return new FactoriaError('FCT_E107', `Storage request failed: ${method} ${safeUrl(url)} answered ${status}.`, {
    meta: { method, url: safeUrl(url), key, status, ...(errorCode === null ? {} : { errorCode }) },
  })
}

async function ensureOk(response: Response, method: string, key: string, url: URL): Promise<void> {
  if (response.ok) return
  const errorCode = response.headers.get('x-ms-error-code')
  await response.body?.cancel()
  throw errorForStatus(method, url, response.status, key, errorCode)
}

function notFound(path: string): FactoriaError {
  return new FactoriaError('FCT_E105', `File not found: ${path}.`, { meta: { path } })
}

function abortError(key: string): FactoriaError {
  return new FactoriaError('FCT_E125', `Storage write failed: ${key}: the caller aborted the upload.`, { meta: { key, reason: 'aborted' } })
}

function throwIfAborted(signal: AbortSignal | undefined, key: string): void {
  if (signal?.aborted === true) throw abortError(key)
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599)
}

function wait(milliseconds: number, signal: AbortSignal | undefined, key: string): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(abortError(key))
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }
    const timer = setTimeout(finish, milliseconds)
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(abortError(key))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) onAbort()
  })
}

async function nodeRequest(url: URL, method: string, headers: Record<string, string>, body: Uint8Array | undefined, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest
  const requestHeaders = { ...headers }
  if (body !== undefined) requestHeaders['content-length'] = String(body.byteLength)
  return await new Promise<Response>((resolve, reject) => {
    const request = send(url, {
      method,
      headers: requestHeaders,
      timeout: timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    }, (message: IncomingMessage) => {
      const status = message.statusCode ?? 0
      if (status >= 300 && status < 400) message.resume()
      const responseHeaders = new Headers()
      for (const [name, value] of Object.entries(message.headers)) {
        if (value === undefined) continue
        for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(name, item)
      }
      const empty = method === 'HEAD' || status === 204 || status === 304
      if (empty) message.resume()
      resolve(new Response(empty ? null : (Readable.toWeb(message) as ReadableStream<Uint8Array>), { status, headers: responseHeaders }))
    })
    request.on('timeout', () => request.destroy(new Error('timeout')))
    request.on('error', (error: Error) => reject(error))
    request.end(body)
  })
}

async function* partsOf(stream: ReadableStream<Uint8Array>, size: number, signal?: AbortSignal, key = ''): AsyncGenerator<Uint8Array, void, undefined> {
  const reader = stream.getReader()
  let finished = false
  const cancel = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    let block = new Uint8Array(size)
    let filled = 0
    for (;;) {
      const { done, value } = await reader.read()
      throwIfAborted(signal, key)
      if (done) break
      let offset = 0
      while (offset < value.byteLength) {
        const take = Math.min(size - filled, value.byteLength - offset)
        block.set(value.subarray(offset, offset + take), filled)
        filled += take
        offset += take
        if (filled === size) {
          yield block
          block = new Uint8Array(size)
          filled = 0
        }
      }
    }
    finished = true
    if (filled > 0) yield block.subarray(0, filled)
  } finally {
    signal?.removeEventListener('abort', cancel)
    if (finished) reader.releaseLock()
    else await reader.cancel().catch(() => undefined)
  }
}

function xmlUnescape(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, name: string) => {
    if (name === 'amp') return '&'
    if (name === 'lt') return '<'
    if (name === 'gt') return '>'
    if (name === 'quot') return '"'
    if (name === 'apos') return "'"
    const code = name.startsWith('#x') || name.startsWith('#X') ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10)
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
  })
}

function xmlText(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)
  return match?.[1] === undefined ? undefined : xmlUnescape(match[1])
}

function xmlItems(xml: string, parent: 'Blob' | 'BlobPrefix'): string[] {
  return [...xml.matchAll(new RegExp(`<${parent}>([\\s\\S]*?)</${parent}>`, 'g'))]
    .map(([, item]) => xmlText(item ?? '', 'Name'))
    .filter((name): name is string => name !== undefined)
}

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

function objectHeaders(options: PutOptions): Record<string, string> {
  const headers: Record<string, string> = {}
  if (options.contentType !== undefined) headers['x-ms-blob-content-type'] = options.contentType
  if (options.contentDisposition !== undefined) headers['x-ms-blob-content-disposition'] = options.contentDisposition
  if (options.cacheControl !== undefined) headers['x-ms-blob-cache-control'] = options.cacheControl
  return headers
}

function dfsObjectHeaders(options: PutOptions): Record<string, string> {
  return Object.fromEntries(Object.entries(objectHeaders(options)).map(([name, value]) => [name.replace('x-ms-blob-', 'x-ms-'), value]))
}

function responseDate(value: string | null, method: string, url: URL, key: string): Date {
  if (value === null) throw new FactoriaError('FCT_E107', `Storage request failed: ${method} ${safeUrl(url)} did not include Last-Modified.`, { meta: { method, url: safeUrl(url), key } })
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) throw new FactoriaError('FCT_E107', `Storage request failed: ${method} ${safeUrl(url)} included an invalid Last-Modified.`, { meta: { method, url: safeUrl(url), key } })
  return date
}

/** A disk backed by Azure Blob Storage using container-scoped SAS requests and block uploads. */
export function azure(options: AzureDiskOptions): AzureDisk {
  const hasAccount = options.account !== undefined
  const hasEndpoint = options.endpoint !== undefined
  if (hasAccount === hasEndpoint) invalidOptions('provide exactly one of account or endpoint.')
  if (typeof options.container !== 'string' || !/^(?=.{3,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/.test(options.container)) {
    invalidOptions('container must be 3–63 lowercase letters, digits or single hyphens, with no leading or trailing hyphen.')
  }
  if (typeof options.sas !== 'string' || options.sas.replace(/^\?/, '').trim() === '') invalidOptions('sas must be a non-empty query string.')
  if (options.mode !== undefined && options.mode !== 'blob' && options.mode !== 'dfs') invalidOptions('mode must be blob or dfs.')
  if (hasAccount && (typeof options.account !== 'string' || !/^[a-z0-9]{3,24}$/.test(options.account))) invalidOptions('account must be 3–24 lowercase letters or digits.')

  const mode = options.mode ?? 'blob'
  const endpointText = options.endpoint ?? `https://${options.account}.${mode === 'dfs' ? 'dfs' : 'blob'}.core.windows.net`
  let endpoint: URL
  try {
    endpoint = new URL(endpointText)
  } catch {
    return invalidOptions('endpoint must be an absolute URL.')
  }
  const localHost = endpoint.hostname === 'localhost' || endpoint.hostname === '127.0.0.1'
  if ((endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && localHost)) || endpoint.username !== '' || endpoint.password !== '' || endpoint.search !== '' || endpoint.hash !== '') {
    invalidOptions('endpoint must use HTTPS (HTTP is allowed only for localhost or 127.0.0.1) and must not contain credentials, a query or a fragment.')
  }
  if (endpointText === '' || !endpoint.hostname) invalidOptions('endpoint must include a host.')

  const container = options.container
  const sas = options.sas.startsWith('?') ? options.sas.slice(1) : options.sas
  const timeoutMs = positiveInteger('timeoutMs', options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1, 3_600_000)
  const retries = positiveInteger('retries', options.retries ?? 2, 0, 10)
  const blockSize = positiveInteger('blockSize', options.blockSize ?? DEFAULT_BLOCK_SIZE, 1, MAX_BLOCK_SIZE)
  let basePrefix: string
  try {
    basePrefix = options.prefix === undefined ? '' : directoryKey(options.prefix)
  } catch {
    return invalidOptions('prefix must be a safe relative storage path.')
  }

  const endpointPath = endpoint.pathname.replace(/\/+$/, '')
  const rootPrefix = basePrefix === '' ? '' : `${basePrefix}/`
  const encodedContainer = encodeSegment(container)
  const encodeKey = (key: string) => key.split('/').map(encodeSegment).join('/')
  const blobUrl = (key: string): URL => new URL(`${endpoint.origin}${endpointPath}/${encodedContainer}${key === '' ? '' : `/${encodeKey(key)}`}`)
  const fullKey = (key: string): string => (basePrefix === '' ? key : key === '' ? basePrefix : `${basePrefix}/${key}`)
  const relativeKey = (key: string): string | undefined => (rootPrefix === '' ? key : key.startsWith(rootPrefix) ? key.slice(rootPrefix.length) : undefined)
  const sasParams = new URLSearchParams(sas)

  async function call(method: string, key: string, query: Query = {}, headers: Record<string, string> = {}, body?: Uint8Array, signal?: AbortSignal): Promise<Response> {
    const url = blobUrl(key)
    for (const [name, value] of sasParams) url.searchParams.append(name, value)
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value)
    const requestHeaders = { 'x-ms-version': API_VERSION, ...headers }
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal, key)
      let response: Response
      try {
        response = await nodeRequest(url, method, requestHeaders, body, timeoutMs, signal)
      } catch {
        if (signal?.aborted === true) throw abortError(key)
        if (attempt >= retries) {
          throw new FactoriaError('FCT_E107', `Storage request failed: ${method} ${safeUrl(url)} due to a network error.`, { meta: { method, url: safeUrl(url), key, reason: 'network' } })
        }
        await wait(Math.min(100 * 2 ** attempt, 2_000), signal, key)
        continue
      }
      if (!retryableStatus(response.status) || attempt >= retries) return response
      await response.body?.cancel()
      await wait(Math.min(100 * 2 ** attempt, 2_000), signal, key)
    }
  }

  async function putBlob(key: string, body: Uint8Array, putOptions: PutOptions): Promise<void> {
    throwIfAborted(putOptions.signal, key)
    const response = await call('PUT', key, {}, { 'x-ms-blob-type': 'BlockBlob', ...objectHeaders(putOptions) }, body, putOptions.signal)
    await ensureOk(response, 'PUT', key, blobUrl(key))
    await response.body?.cancel()
  }

  async function putBlocks(key: string, parts: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, putOptions: PutOptions): Promise<void> {
    throwIfAborted(putOptions.signal, key)
    const blockIds: string[] = []
    let index = 0
    for await (const part of parts) {
      throwIfAborted(putOptions.signal, key)
      index++
      if (index > MAX_BLOCKS) throw new FactoriaError('FCT_E125', `Storage write failed: ${key} exceeds ${MAX_BLOCKS} blocks.`, { meta: { key, reason: 'too-many-blocks' } })
      const blockId = Buffer.from(String(index).padStart(8, '0')).toString('base64')
      blockIds.push(blockId)
      const response = await call('PUT', key, { comp: 'block', blockid: blockId }, {}, part, putOptions.signal)
      await ensureOk(response, 'Put Block', key, blobUrl(key))
      await response.body?.cancel()
    }
    if (blockIds.length === 0) {
      await putBlob(key, new Uint8Array(0), putOptions)
      return
    }
    throwIfAborted(putOptions.signal, key)
    const xml = `<?xml version="1.0" encoding="utf-8"?><BlockList>${blockIds.map((id) => `<Latest>${id}</Latest>`).join('')}</BlockList>`
    const response = await call('PUT', key, { comp: 'blocklist' }, objectHeaders(putOptions), new TextEncoder().encode(xml), putOptions.signal)
    await ensureOk(response, 'Put Block List', key, blobUrl(key))
    await response.body?.cancel()
  }

  async function putDfs(key: string, parts: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, putOptions: PutOptions): Promise<void> {
    throwIfAborted(putOptions.signal, key)
    const created = await call('PUT', key, { resource: 'file' }, dfsObjectHeaders(putOptions), new Uint8Array(0), putOptions.signal)
    await ensureOk(created, 'Create File', key, blobUrl(key))
    await created.body?.cancel()
    let position = 0
    for await (const part of parts) {
      throwIfAborted(putOptions.signal, key)
      const response = await call('PATCH', key, { action: 'append', position: String(position) }, { 'x-ms-write': 'append', 'content-length': String(part.byteLength), 'content-type': 'application/octet-stream' }, part, putOptions.signal)
      await ensureOk(response, 'Append File', key, blobUrl(key))
      await response.body?.cancel()
      position += part.byteLength
    }
    throwIfAborted(putOptions.signal, key)
    const flushed = await call('PATCH', key, { action: 'flush', position: String(position) }, { 'x-ms-write': 'flush' }, new Uint8Array(0), putOptions.signal)
    await ensureOk(flushed, 'Flush File', key, blobUrl(key))
    await flushed.body?.cancel()
  }

  async function putStream(key: string, stream: ReadableStream<Uint8Array>, putOptions: PutOptions): Promise<void> {
    const iterator = partsOf(stream, blockSize, putOptions.signal, key)[Symbol.asyncIterator]()
    const first = await iterator.next()
    const firstPart = first.value as Uint8Array | undefined
    if (firstPart === undefined) return putBlob(key, new Uint8Array(0), putOptions)
    const firstBlock: Uint8Array = firstPart
    const second = await iterator.next()
    const secondPart = second.value as Uint8Array | undefined
    if (secondPart === undefined) return putBlob(key, firstBlock, putOptions)
    const secondBlock: Uint8Array = secondPart
    async function* allParts(): AsyncGenerator<Uint8Array, void, undefined> {
      yield firstBlock
      yield secondBlock
      for (;;) {
        const next = await iterator.next()
        if (next.done) return
        yield next.value
      }
    }
    await putBlocks(key, allParts(), putOptions)
  }

  const disk: AzureDisk = {
    visibility: 'private',

    async put(path: string, contents: string | Uint8Array | ReadableStream<Uint8Array>, putOptions: PutOptions = {}): Promise<void> {
      const key = fullKey(normalizePath(path))
      assertPutOptions(key, putOptions)
      throwIfAborted(putOptions.signal, key)
      if (mode === 'dfs') {
        if (contents instanceof ReadableStream) return putDfs(key, partsOf(contents, blockSize, putOptions.signal, key), putOptions)
        const bytes = typeof contents === 'string' ? new TextEncoder().encode(contents) : contents
        return putDfs(key, (function* () {
          for (let offset = 0; offset < bytes.byteLength; offset += blockSize) yield bytes.subarray(offset, Math.min(offset + blockSize, bytes.byteLength))
        })(), putOptions)
      }
      if (contents instanceof ReadableStream) return putStream(key, contents, putOptions)
      const bytes = typeof contents === 'string' ? new TextEncoder().encode(contents) : contents
      if (bytes.byteLength <= blockSize) return putBlob(key, bytes, putOptions)
      await putBlocks(key, (function* () {
        for (let offset = 0; offset < bytes.byteLength; offset += blockSize) yield bytes.subarray(offset, Math.min(offset + blockSize, bytes.byteLength))
      })(), putOptions)
    },

    async putFile(path: string, localFilePath: string, putOptions: PutOptions = {}): Promise<void> {
      const key = fullKey(normalizePath(path))
      assertPutOptions(key, putOptions)
      throwIfAborted(putOptions.signal, key)
      const info = await stat(localFilePath)
      if (!info.isFile()) throw new FactoriaError('FCT_E105', `Not a file: ${localFilePath}.`, { meta: { path: localFilePath } })
      if (info.size === 0 && mode !== 'dfs') return putBlob(key, new Uint8Array(0), putOptions)
      if (info.size <= blockSize && mode !== 'dfs') return putBlob(key, new Uint8Array(await readFile(localFilePath)), putOptions)
      const stream = Readable.toWeb(createReadStream(localFilePath, { highWaterMark: Math.min(blockSize, 1024 * 1024) })) as ReadableStream<Uint8Array>
      if (mode === 'dfs') return putDfs(key, partsOf(stream, blockSize, putOptions.signal, key), putOptions)
      await putBlocks(key, partsOf(stream, blockSize, putOptions.signal, key), putOptions)
    },

    async get(path: string): Promise<Uint8Array> {
      const key = fullKey(normalizePath(path))
      const url = blobUrl(key)
      const response = await call('GET', key)
      if (response.status === 404) {
        await response.body?.cancel()
        throw notFound(normalizePath(path))
      }
      await ensureOk(response, 'GET', key, url)
      return new Uint8Array(await response.arrayBuffer())
    },

    async stream(path: string): Promise<ReadableStream<Uint8Array>> {
      const clean = normalizePath(path)
      const key = fullKey(clean)
      const response = await call('GET', key)
      if (response.status === 404) {
        await response.body?.cancel()
        throw notFound(clean)
      }
      await ensureOk(response, 'GET', key, blobUrl(key))
      return response.body ?? new ReadableStream<Uint8Array>({ start: (controller) => controller.close() })
    },

    async exists(path: string): Promise<boolean> {
      const key = fullKey(normalizePath(path))
      const response = await call('HEAD', key)
      if (response.status === 404) return false
      await ensureOk(response, 'HEAD', key, blobUrl(key))
      await response.body?.cancel()
      return true
    },

    async stat(path: string): Promise<AzureFileStat> {
      const clean = normalizePath(path)
      const key = fullKey(clean)
      const url = blobUrl(key)
      const response = await call('HEAD', key)
      if (response.status === 404) {
        await response.body?.cancel()
        throw notFound(clean)
      }
      await ensureOk(response, 'HEAD', key, url)
      const rawSize = response.headers.get('content-length') ?? '0'
      const size = Number(rawSize)
      if (!Number.isSafeInteger(size) || size < 0) throw new FactoriaError('FCT_E107', `Storage request failed: HEAD ${safeUrl(url)} included an invalid Content-Length.`, { meta: { method: 'HEAD', url: safeUrl(url), key } })
      const result: AzureFileStat = {
        size,
        lastModified: responseDate(response.headers.get('last-modified'), 'HEAD', url, key),
        ...(response.headers.get('content-type') === null ? {} : { contentType: response.headers.get('content-type') as string }),
        ...(response.headers.get('etag') === null ? {} : { etag: response.headers.get('etag') as string }),
      }
      await response.body?.cancel()
      return result
    },

    async delete(path: string, deleteOptions: { readonly signal?: AbortSignal } = {}): Promise<void> {
      const key = fullKey(normalizePath(path))
      const response = await call('DELETE', key, {}, {}, undefined, deleteOptions.signal)
      if (response.status !== 404) await ensureOk(response, 'DELETE', key, blobUrl(key))
      await response.body?.cancel()
    },

    url(path: string): string {
      return blobUrl(fullKey(normalizePath(path))).href
    },

    async copy(from: string, to: string): Promise<void> {
      if (mode === 'dfs') {
        const source = normalizePath(from)
        const target = normalizePath(to)
        const contents = await disk.stream(source)
        await disk.put(target, contents)
        return
      }
      const sourceKey = fullKey(normalizePath(from))
      const targetKey = fullKey(normalizePath(to))
      const sourceUrl = blobUrl(sourceKey)
      for (const [name, value] of sasParams) sourceUrl.searchParams.append(name, value)
      const destinationUrl = blobUrl(targetKey)
      const response = await call('PUT', targetKey, {}, { 'x-ms-copy-source': sourceUrl.href }, new Uint8Array(0))
      if (response.status === 404) {
        await response.body?.cancel()
        throw notFound(normalizePath(from))
      }
      await ensureOk(response, 'Copy Blob', targetKey, destinationUrl)
      let status = response.headers.get('x-ms-copy-status')?.toLowerCase() ?? (response.status === 202 ? 'pending' : '')
      await response.body?.cancel()
      let delay = 100
      let polls = 0
      const deadline = Date.now() + timeoutMs
      while (status === 'pending') {
        if (Date.now() >= deadline || polls >= 60) throw new FactoriaError('FCT_E107', `Storage copy failed: ${safeUrl(destinationUrl)} did not finish before the timeout.`, { meta: { method: 'Copy Blob', url: safeUrl(destinationUrl), key: targetKey, reason: 'copy-timeout' } })
        await wait(delay, undefined, targetKey)
        delay = Math.min(delay * 2, 1_000)
        polls++
        const check = await call('HEAD', targetKey)
        await ensureOk(check, 'Copy Blob status', targetKey, destinationUrl)
        status = check.headers.get('x-ms-copy-status')?.toLowerCase() ?? ''
        await check.body?.cancel()
      }
      if (status !== 'success') throw new FactoriaError('FCT_E107', `Storage copy failed: ${safeUrl(destinationUrl)} returned status ${status || 'unknown'}.`, { meta: { method: 'Copy Blob', url: safeUrl(destinationUrl), key: targetKey, status: status || 'unknown' } })
    },

    async move(from: string, to: string): Promise<void> {
      if (mode === 'dfs') {
        const sourceKey = fullKey(normalizePath(from))
        const targetKey = fullKey(normalizePath(to))
        const source = `/${encodeSegment(container)}/${encodeKey(sourceKey)}`
        const response = await call('PUT', targetKey, {}, { 'x-ms-rename-source': source })
        if (response.status === 404) {
          await response.body?.cancel()
          throw notFound(normalizePath(from))
        }
        await ensureOk(response, 'Rename File', targetKey, blobUrl(targetKey))
        await response.body?.cancel()
        return
      }
      await disk.copy(from, to)
      await disk.delete(from)
    },

    async *list(directory: string, listOptions: ListOptions = {}): AsyncIterable<ListEntry> {
      const dir = directoryKey(directory)
      const localPrefix = dir === '' ? '' : `${dir}/`
      const queryPrefix = `${rootPrefix}${localPrefix}`
      const recursive = listOptions.recursive === true
      const signal = listOptions.signal
      throwIfAborted(signal, queryPrefix)
      if (mode === 'dfs') {
        const seenDirectories = new Set<string>()
        let continuation: string | undefined
        do {
          const query: Record<string, string> = { resource: 'filesystem', recursive: String(recursive) }
          if (queryPrefix !== '') query.directory = queryPrefix.replace(/\/$/, '')
          if (continuation !== undefined) query.continuation = continuation
          throwIfAborted(signal, queryPrefix)
          const response = await call('GET', '', query, {}, undefined, signal)
          await ensureOk(response, 'List Paths', queryPrefix, blobUrl(''))
          let result: { paths?: unknown; continuation?: unknown }
          try {
            result = await response.json() as { paths?: unknown; continuation?: unknown }
          } catch {
            throw new FactoriaError('FCT_E107', `Storage request failed: List Paths ${safeUrl(blobUrl(''))} returned invalid JSON.`, { meta: { method: 'List Paths', url: safeUrl(blobUrl('')), key: queryPrefix, reason: 'invalid-json' } })
          }
          if (!Array.isArray(result.paths)) throw new FactoriaError('FCT_E107', `Storage request failed: List Paths ${safeUrl(blobUrl(''))} returned invalid paths.`, { meta: { method: 'List Paths', url: safeUrl(blobUrl('')), key: queryPrefix, reason: 'invalid-response' } })
          for (const item of result.paths) {
            if (typeof item !== 'object' || item === null || typeof (item as { name?: unknown }).name !== 'string') continue
            const name = (item as { name: string }).name.replace(/\/+$/, '')
            const stripped = relativeKey(name)
            if (stripped === undefined || stripped === '' || (localPrefix !== '' && !stripped.startsWith(localPrefix) && stripped !== dir)) continue
            const entry = { type: (item as { isDirectory?: unknown }).isDirectory === true ? 'directory' as const : 'file' as const, path: stripped }
            if (entry.type === 'directory') {
              if (seenDirectories.has(entry.path)) continue
              seenDirectories.add(entry.path)
            }
            yield entry
          }
          const next = response.headers.get('x-ms-continuation') ?? (typeof result.continuation === 'string' ? result.continuation : '')
          if (next !== '' && next === continuation) throw new FactoriaError('FCT_E107', 'Storage request failed: List Paths repeated its continuation token.', { meta: { method: 'List Paths', key: queryPrefix } })
          continuation = next || undefined
        } while (continuation !== undefined)
        return
      }
      const seenDirectories = new Set<string>()
      let marker: string | undefined
      do {
        const query: Record<string, string> = { comp: 'list', restype: 'container' }
        if (queryPrefix !== '') query.prefix = queryPrefix
        if (!recursive) query.delimiter = '/'
        if (marker !== undefined) query.marker = marker
        throwIfAborted(signal, queryPrefix)
        const response = await call('GET', '', query, {}, undefined, signal)
        await ensureOk(response, 'List Blobs', queryPrefix, blobUrl(''))
        const xml = await response.text()
        for (const full of xmlItems(xml, 'BlobPrefix')) {
          const stripped = relativeKey(full.replace(/\/+$/, ''))
          if (stripped === undefined || stripped === '') continue
          const entry = { type: 'directory' as const, path: stripped }
          if (!seenDirectories.has(entry.path)) {
            seenDirectories.add(entry.path)
            yield entry
          }
        }
        for (const full of xmlItems(xml, 'Blob')) {
          const stripped = relativeKey(full)
          if (stripped === undefined || stripped === '' || stripped.endsWith('/')) continue
          if (recursive) {
            const segments = stripped.split('/')
            for (let index = 1; index < segments.length; index++) {
              const path = segments.slice(0, index).join('/')
              if (path !== dir && !seenDirectories.has(path)) {
                seenDirectories.add(path)
                yield { type: 'directory', path }
              }
            }
          }
          yield { type: 'file', path: stripped }
        }
        marker = xmlText(xml, 'NextMarker') || undefined
        if (marker !== undefined && marker === query.marker) throw new FactoriaError('FCT_E107', 'Storage request failed: List Blobs repeated its marker.', { meta: { method: 'List Blobs' } })
      } while (marker !== undefined)
    },

    async deleteDirectory(directory: string): Promise<void> {
      const prefix = directoryKey(directory)
      if (prefix === '') throw new FactoriaError('FCT_E104', 'Refusing to delete the disk root.', { meta: { reason: 'root' } })
      if (mode === 'dfs') {
        const key = fullKey(prefix)
        const response = await call('DELETE', key, { recursive: 'true' })
        if (response.status !== 404) await ensureOk(response, 'DELETE', key, blobUrl(key))
        await response.body?.cancel()
        return
      }
      for await (const entry of disk.list(prefix, { recursive: true })) {
        if (entry.type === 'file') await disk.delete(entry.path)
      }
    },
  }

  return disk
}
