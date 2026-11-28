import { Duplex } from 'node:stream'
import { createZstdCompress } from 'node:zlib'
import { FactoriaError } from '@factoria-js/core'
import type { CompressionEncoding, CompressionOptions } from './contracts.ts'

const KNOWN_ENCODINGS: readonly CompressionEncoding[] = ['zstd', 'br', 'gzip']

/** Defaults for `ServerConfig.compression`. */
export const COMPRESSION_DEFAULTS: Required<CompressionOptions> = {
  encodings: KNOWN_ENCODINGS,
  threshold: 1024,
}

/** `Accept-Encoding` / `Content-Encoding` token for each encoding. */
const TOKENS: Readonly<Record<CompressionEncoding, string>> = { zstd: 'zstd', br: 'br', gzip: 'gzip' }

/** Media types that are already compressed (or incompressible): sending them through an encoder only wastes CPU. */
const INCOMPRESSIBLE_TYPES: ReadonlySet<string> = new Set([
  'font/woff',
  'font/woff2',
  'application/zip',
  'application/gzip',
  'application/x-gzip',
  'application/zstd',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/pdf',
  'application/octet-stream',
])

/** Validates `ServerConfig.compression` and applies the defaults; `false` stays `false`. */
export function resolveCompression(options: CompressionOptions | false | undefined): Required<CompressionOptions> | false {
  if (options === false) return false
  const encodings = options?.encodings ?? COMPRESSION_DEFAULTS.encodings
  const threshold = options?.threshold ?? COMPRESSION_DEFAULTS.threshold
  for (const encoding of encodings) {
    if (!KNOWN_ENCODINGS.includes(encoding)) {
      throw new FactoriaError('FCT_E011', `Invalid server config: compression.encodings has unknown encoding ${JSON.stringify(encoding)}; use ${KNOWN_ENCODINGS.join(', ')}.`)
    }
  }
  if (!Number.isInteger(threshold) || threshold < 0) {
    throw new FactoriaError('FCT_E011', `Invalid server config: compression.threshold must be a non-negative integer, got ${String(threshold)}.`)
  }
  return Object.freeze({ encodings: Object.freeze([...new Set(encodings)]), threshold })
}

/** The q-value of one `Accept-Encoding` member's parameters (`q=0.5`); 1 when absent or not a number. */
function qualityOf(parameters: readonly string[]): number {
  for (const parameter of parameters) {
    const trimmed = parameter.trim().toLowerCase()
    if (!trimmed.startsWith('q=')) continue
    const q = Number(trimmed.slice(2).trim())
    return Number.isNaN(q) ? 1 : Math.min(1, Math.max(0, q))
  }
  return 1
}

/**
 * Picks the response encoding from an `Accept-Encoding` header value. Members with `q=0` are refused,
 * `*` covers every coding not named, and equal q-values are broken by the order of `offered`
 * (the server's preference). Returns `undefined` when nothing offered is acceptable (e.g. `identity` only).
 * The header is parsed by splitting; no regular expression touches it.
 */
export function negotiateEncoding(acceptEncoding: string | null, offered: readonly CompressionEncoding[]): CompressionEncoding | undefined {
  if (acceptEncoding === null || offered.length === 0) return undefined
  const named = new Map<string, number>()
  let wildcard: number | undefined
  for (const member of acceptEncoding.split(',')) {
    const [coding = '', ...parameters] = member.split(';')
    const name = coding.trim().toLowerCase()
    if (name === '') continue
    const quality = qualityOf(parameters)
    if (name === '*') wildcard = quality
    else if (!named.has(name)) named.set(name, quality)
  }
  let best: CompressionEncoding | undefined
  let bestQuality = 0
  for (const encoding of offered) {
    const quality = named.get(TOKENS[encoding]) ?? wildcard ?? 0
    if (quality > bestQuality) {
      best = encoding
      bestQuality = quality
    }
  }
  return best
}

function isIncompressibleType(contentType: string | null): boolean {
  if (contentType === null) return false
  const type = (contentType.split(';')[0] ?? '').trim().toLowerCase()
  if (type.startsWith('video/') || type.startsWith('audio/')) return true
  if (type.startsWith('image/')) return type !== 'image/svg+xml'
  return INCOMPRESSIBLE_TYPES.has(type)
}

function hasDirective(header: string | null, directive: string): boolean {
  if (header === null) return false
  return header.split(',').some((part) => part.split('=')[0]?.trim().toLowerCase() === directive)
}

/** True when the response must be sent as is, whatever the client accepts. */
function shouldSkip(response: Response, threshold: number): boolean {
  if (response.body === null) return true
  if (response.status === 204 || response.status === 304 || response.status < 200) return true
  const { headers } = response
  if (headers.has('content-encoding')) return true
  if (hasDirective(headers.get('cache-control'), 'no-transform')) return true
  const contentType = headers.get('content-type')
  if (contentType !== null && (contentType.split(';')[0] ?? '').trim().toLowerCase() === 'text/event-stream') return true
  if (isIncompressibleType(contentType)) return true
  const length = headers.get('content-length')
  if (length !== null) {
    const bytes = Number(length)
    if (Number.isInteger(bytes) && bytes >= 0 && bytes < threshold) return true
  }
  return false
}

function encoderFor(encoding: CompressionEncoding): ReadableWritablePair<Uint8Array, Uint8Array> {
  if (encoding === 'zstd') return Duplex.toWeb(createZstdCompress()) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>
  // `brotli` is a valid CompressionStream format in Node but missing from the DOM typings.
  return new CompressionStream(encoding === 'br' ? ('brotli' as 'gzip') : 'gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>
}

/**
 * Streams the body through `encoding` and sets `Content-Encoding`, drops `Content-Length`, and adds
 * `Accept-Encoding` to `Vary`. The body is piped, never buffered. Responses that should not be touched
 * are returned unchanged: no body (so HEAD too), 204/304/1xx, an existing `Content-Encoding`,
 * `Cache-Control: no-transform` (a handler's per-response opt-out), `text/event-stream`, already-compressed
 * media types, and a known `Content-Length` below `threshold`.
 */
export function compressResponse(response: Response, encoding: CompressionEncoding, threshold: number): Response {
  if (shouldSkip(response, threshold)) return response
  const headers = new Headers(response.headers)
  headers.set('content-encoding', TOKENS[encoding])
  headers.delete('content-length')
  const vary = headers.get('vary')
  if (vary === null || vary.trim() === '') headers.set('vary', 'accept-encoding')
  else if (!vary.split(',').some((part) => ['accept-encoding', '*'].includes(part.trim().toLowerCase()))) headers.set('vary', `${vary}, accept-encoding`)
  // The bytes change, so a strong validator no longer matches the representation.
  const etag = headers.get('etag')
  if (etag !== null && !etag.startsWith('W/')) headers.set('etag', `W/${etag}`)
  const body = (response.body as ReadableStream<Uint8Array>).pipeThrough(encoderFor(encoding))
  return new Response(body, { status: response.status, statusText: response.statusText, headers })
}
