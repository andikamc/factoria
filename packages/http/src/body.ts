import { FactoriaError } from '@factoria-js/core'

const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/** Query and form values: one string, or an array when a key repeats. */
export type StringRecord = Record<string, string | string[]>

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Recursively copies objects into prototype-less ones and drops `__proto__`, `constructor`, `prototype`. */
export function toSafeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toSafeValue)
  if (!isPlainObject(value)) return value
  const safe: Record<string, unknown> = Object.create(null)
  for (const key of Object.keys(value)) {
    if (!UNSAFE_KEYS.has(key)) safe[key] = toSafeValue(value[key])
  }
  return safe
}

/** `URLSearchParams` → prototype-less record; repeated keys become arrays. */
export function searchParamsToRecord(params: URLSearchParams): StringRecord {
  const record: StringRecord = Object.create(null)
  for (const [key, value] of params) {
    if (UNSAFE_KEYS.has(key)) continue
    const existing = record[key]
    if (existing === undefined) record[key] = value
    else if (Array.isArray(existing)) existing.push(value)
    else record[key] = [existing, value]
  }
  return record
}

function tooLarge(limit: number): FactoriaError {
  return new FactoriaError('FCT_E043', `The request body is larger than the ${limit} byte limit.`, { meta: { limit } })
}

/** Rejects early (413) when `Content-Length` already exceeds `limit`. A malformed value is FCT_E047. */
export function checkContentLength(request: Request, limit: number): void {
  const header = request.headers.get('content-length')
  if (header === null) return
  const length = Number(header)
  if (!Number.isInteger(length) || length < 0) throw new FactoriaError('FCT_E047', 'The Content-Length header is not a valid number.')
  if (length > limit) {
    void request.body?.cancel().catch(() => {})
    throw tooLarge(limit)
  }
}

/**
 * Returns a request whose body errors with FCT_E043 (413) as soon as more than `limit` bytes pass through.
 * Every reader of the returned request (the handler's `arrayBuffer()`/`formData()`/`body`, and `parseBody`)
 * shares this one capped stream, so the limit holds without a `Content-Length` and on routes with no body schema.
 * A request without a body is returned as is.
 */
export function capRequestBody(request: Request, limit: number): Request {
  if (request.body === null) return guardFormData(request)
  let total = 0
  const cap = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength
      if (total > limit) throw tooLarge(limit)
      controller.enqueue(chunk)
    },
  })
  return guardFormData(new Request(request, { body: request.body.pipeThrough(cap), duplex: 'half' } as RequestInit))
}

/**
 * `Request.formData()` throws a bare TypeError when the body is not form-encoded, which the kernel can only report
 * as an unknown 500 (FCT_E049). Answer 415 FCT_E048, the same code `parseBody` uses for an unsupported type, so a
 * handler that reads a form from a JSON request gets a client error instead of a server error.
 */
function guardFormData(request: Request): Request {
  const original = request.formData.bind(request)
  Object.defineProperty(request, 'formData', {
    configurable: true,
    value: async (): Promise<FormData> => {
      const type = mediaType(request)
      if (type !== 'application/x-www-form-urlencoded' && type !== 'multipart/form-data') {
        void request.body?.cancel().catch(() => {})
        throw new FactoriaError('FCT_E048', `Content-Type "${type === '' ? '(none)' : type}" is not a form type; formData() needs application/x-www-form-urlencoded or multipart/form-data.`)
      }
      return original()
    },
  })
  return request
}

/** Reads the body through a stream reader and aborts (413) as soon as `limit` bytes are exceeded. */
export async function readBody(request: Request, limit: number): Promise<Uint8Array> {
  checkContentLength(request, limit)
  if (request.body === null) return new Uint8Array(0)
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => {})
      throw tooLarge(limit)
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function mediaType(request: Request): string {
  return (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
}

function dropUnsafeKeys(key: string, value: unknown): unknown {
  return UNSAFE_KEYS.has(key) ? undefined : value
}

/**
 * Parses the body for a route that has a `body` schema.
 * JSON, `application/x-www-form-urlencoded` and `text/plain` are supported (415 FCT_E048 otherwise);
 * an empty body is `undefined`; malformed input is 400 FCT_E047; over the limit is 413 FCT_E043.
 */
export async function parseBody(request: Request, limit: number): Promise<unknown> {
  checkContentLength(request, limit)
  if (request.body === null) return undefined
  const type = mediaType(request)
  const isJson = type === 'application/json' || type.endsWith('+json')
  const isForm = type === 'application/x-www-form-urlencoded'
  if (!isJson && !isForm && type !== 'text/plain') {
    void request.body.cancel().catch(() => {})
    throw new FactoriaError('FCT_E048', `Content-Type "${type === '' ? '(none)' : type}" is not supported; use application/json, application/x-www-form-urlencoded or text/plain.`)
  }

  const bytes = await readBody(request, limit)
  if (bytes.byteLength === 0) return undefined

  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    throw new FactoriaError('FCT_E047', 'The request body is not valid UTF-8.', { cause: error })
  }

  if (isForm) return searchParamsToRecord(new URLSearchParams(text))
  if (!isJson) return text
  try {
    return toSafeValue(JSON.parse(text, dropUnsafeKeys))
  } catch (error) {
    throw new FactoriaError('FCT_E047', 'The request body is not valid JSON.', { cause: error })
  }
}
