import { FactoriaError } from '@factoria-js/core'
import type { ProblemDetails } from '@factoria-js/core'
import type { ResponseHelpers } from './contracts.ts'

const JSON_TYPE = 'application/json; charset=utf-8'
const TEXT_TYPE = 'text/plain; charset=utf-8'
const PROBLEM_TYPE = 'application/problem+json'

function withContentType(init: ResponseInit | undefined, contentType: string): ResponseInit {
  const headers = new Headers(init?.headers)
  if (!headers.has('content-type')) headers.set('content-type', contentType)
  return { ...init, headers }
}

function jsonBody(data: unknown): string {
  const body = JSON.stringify(data)
  if (body === undefined) {
    throw new FactoriaError('FCT_E049', 'The response value cannot be serialized as JSON (functions and symbols have no JSON form).')
  }
  return body
}

/** `application/problem+json` response for RFC 9457 Problem Details. Status comes from `init` or the problem. */
export function problemResponse(problem: ProblemDetails, init?: ResponseInit): Response {
  return new Response(JSON.stringify(problem), withContentType({ status: problem.status, ...init }, PROBLEM_TYPE))
}

/** Converts a handler return value: `Response` as is, string → text, `undefined` → 204, anything else → JSON. */
export function toResponse(value: unknown): Response {
  if (value instanceof Response) return value
  if (value === undefined) return new Response(null, { status: 204 })
  if (typeof value === 'string') return new Response(value, withContentType(undefined, TEXT_TYPE))
  return new Response(jsonBody(value), withContentType(undefined, JSON_TYPE))
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

const unsafeRedirect = (): FactoriaError =>
  new FactoriaError('FCT_E047', 'Unsafe redirect target', { meta: { reason: 'Use a path starting with a single "/" or an absolute http(s):// URL.' } })

/** True for `http:` / `https:` followed by `//` (case-insensitive), the only absolute form accepted. */
function hasHttpAuthority(location: string): boolean {
  const lower = location.toLowerCase()
  return lower.startsWith('http://') || lower.startsWith('https://')
}

/**
 * Open-redirect guard: only paths starting with a single `/`, or absolute `http(s)://` URLs.
 * Protocol-relative (`//host`), `/\host`, backslashes and scheme-only forms (`https:host`) are the
 * caller's mistake or an attack, so they are a 400 FCT_E047 rather than a 500.
 */
function assertSafeRedirect(location: string): void {
  if (hasControlCharacter(location) || location.includes('\\')) throw unsafeRedirect()
  if (location.startsWith('/')) {
    if (location.startsWith('//')) throw unsafeRedirect()
    return
  }
  if (!hasHttpAuthority(location) || !URL.canParse(location)) throw unsafeRedirect()
}

function toStream(body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>): ReadableStream<Uint8Array> {
  if (body instanceof ReadableStream) return body
  const encoder = new TextEncoder()
  const iterator = body[Symbol.asyncIterator]()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next()
        if (next.done === true) controller.close()
        else controller.enqueue(typeof next.value === 'string' ? encoder.encode(next.value) : next.value)
      } catch (error) {
        controller.error(error)
      }
    },
    async cancel(reason) {
      await iterator.return?.(reason)
    },
  })
}

/** `ctx.response`: builds responses; `headers` are merged into whatever the handler returns. */
export function createResponseHelpers(): ResponseHelpers {
  return {
    headers: new Headers(),
    json: (data, init) => new Response(jsonBody(data), withContentType(init, JSON_TYPE)),
    text: (body, init) => new Response(body, withContentType(init, TEXT_TYPE)),
    created(data, location) {
      const headers = new Headers()
      if (location !== undefined) {
        assertSafeRedirect(location)
        headers.set('location', location)
      }
      if (data === undefined) return new Response(null, { status: 201, headers })
      return new Response(jsonBody(data), withContentType({ status: 201, headers }, JSON_TYPE))
    },
    noContent: () => new Response(null, { status: 204 }),
    redirect(location, status = 302) {
      assertSafeRedirect(location)
      return new Response(null, { status, headers: { location } })
    },
    stream(body, init) {
      const contentType = init?.contentType ?? 'application/octet-stream'
      const { contentType: _ignored, ...responseInit } = init ?? {}
      const options = withContentType(responseInit, contentType)
      if (contentType.toLowerCase().startsWith('text/event-stream')) {
        const headers = new Headers(options.headers)
        if (!headers.has('cache-control')) headers.set('cache-control', 'no-cache, no-transform')
        return new Response(toStream(body), { ...options, headers })
      }
      return new Response(toStream(body), options)
    },
    problem: (problem, init) => problemResponse(problem, init),
  }
}
