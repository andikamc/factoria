import type { HttpContext } from '@factoria-js/core'
import type { FactoriaError } from '@factoria-js/core'
import type { Middleware } from '@factoria-js/http'

export type { Middleware }

/** Returns a response with its headers changed; clones the response when its headers are immutable. */
export function withHeaders(response: Response, mutate: (headers: Headers) => void): Response {
  try {
    mutate(response.headers)
    return response
  } catch {
    const headers = new Headers(response.headers)
    mutate(headers)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }
}

/** Adds names to `Vary` without repeating one already there. */
export function addVary(headers: Headers, ...names: readonly string[]): void {
  const present = new Set((headers.get('vary') ?? '').split(',').map((part) => part.trim().toLowerCase()).filter((part) => part !== ''))
  if (present.has('*')) return
  const missing = names.filter((name) => !present.has(name.toLowerCase()))
  if (missing.length === 0) return
  const current = headers.get('vary')
  headers.set('vary', current === null || current.trim() === '' ? missing.join(', ') : `${current}, ${missing.join(', ')}`)
}

/** An RFC 9457 `application/problem+json` response for a framework error. */
export function problem(ctx: HttpContext, error: FactoriaError, headers: Readonly<Record<string, string>> = {}): Response {
  const out = new Headers(headers)
  out.set('content-type', 'application/problem+json')
  return new Response(JSON.stringify(error.toProblem(ctx.requestId)), { status: error.status, headers: out })
}
