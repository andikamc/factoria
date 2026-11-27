import { AssertionError, deepStrictEqual } from 'node:assert'
import type { ActingAsHandler, CookieTestClient, HeadersInput, PostFormOptions, TestClient, TestRequestOptions, TestResponse } from './contracts.ts'

/** Cookies a `withCookies()` client has stored, name → value. */
type CookieJar = Map<string, string>

const BODY_EXCERPT = 200

const excerpt = (text: string): string => (text.length > BODY_EXCERPT ? `${text.slice(0, BODY_EXCERPT)}…` : text)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Returns the first mismatch of `expected` against `actual` as a JSON-pointer-ish path and reason, or undefined. */
function subsetMismatch(actual: unknown, expected: unknown, path: string): string | undefined {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${path}: expected an array, got ${JSON.stringify(actual)}`
    if (actual.length !== expected.length) return `${path}: expected array length ${expected.length}, got ${actual.length}`
    for (let i = 0; i < expected.length; i++) {
      const found = subsetMismatch(actual[i], expected[i], `${path}[${i}]`)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (isRecord(expected)) {
    if (!isRecord(actual)) return `${path}: expected an object, got ${JSON.stringify(actual)}`
    for (const key of Object.keys(expected)) {
      if (!Object.hasOwn(actual, key)) return `${path}.${key}: missing`
      const found = subsetMismatch(actual[key], expected[key], `${path}.${key}`)
      if (found !== undefined) return found
    }
    return undefined
  }
  try {
    deepStrictEqual(actual, expected)
    return undefined
  } catch {
    return `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
  }
}

function buildUrl(baseUrl: string, path: string, query: TestRequestOptions['query']): URL {
  const url = new URL(path, baseUrl)
  if (query !== undefined) {
    for (const [key, value] of Object.entries(query)) {
      if (Array.isArray(value)) for (const item of value) url.searchParams.append(key, String(item))
      else url.searchParams.append(key, String(value))
    }
  }
  return url
}

function mergeHeaders(...sources: readonly HeadersInput[]): Headers {
  const merged = new Headers()
  for (const source of sources) {
    if (source === undefined) continue
    for (const [name, value] of new Headers(source)) merged.set(name, value)
  }
  return merged
}

async function toResponse(method: string, path: string, raw: Response): Promise<TestResponse> {
  const text = await raw.text()
  const describe = (message: string): AssertionError =>
    new AssertionError({ message: `${method} ${path} → ${raw.status}: ${message}\nBody: ${excerpt(text)}`, operator: 'testClient' })

  const response: TestResponse = {
    status: raw.status,
    headers: raw.headers,
    text,
    raw,
    json<T = unknown>(): T {
      if (text === '') return undefined as T
      try {
        return JSON.parse(text) as T
      } catch {
        throw new Error(`${method} ${path} → ${raw.status}: response body is not JSON. Body: ${excerpt(text)}`)
      }
    },
    assertStatus(status) {
      if (raw.status !== status) throw describe(`expected status ${status}`)
      return response
    },
    assertProblem(status, code) {
      response.assertStatus(status)
      const type = raw.headers.get('content-type') ?? ''
      if (!type.startsWith('application/problem+json')) {
        throw describe(`expected content-type application/problem+json, got "${type}"`)
      }
      const body = response.json<unknown>()
      if (!isRecord(body)) throw describe('expected a Problem Details object')
      if (body.status !== status) throw describe(`expected problem status ${status}, got ${JSON.stringify(body.status)}`)
      if (code !== undefined && body.code !== code) throw describe(`expected problem code ${code}, got ${JSON.stringify(body.code)}`)
      return response
    },
    assertHeader(name, value) {
      const actual = raw.headers.get(name)
      if (actual === null) throw describe(`expected header "${name}" to be present`)
      if (typeof value === 'string' && actual !== value) throw describe(`expected header "${name}" to equal "${value}", got "${actual}"`)
      if (value instanceof RegExp && !value.test(actual)) throw describe(`expected header "${name}" to match ${value}, got "${actual}"`)
      return response
    },
    assertJson(expected) {
      const mismatch = subsetMismatch(response.json<unknown>(), expected, '$')
      if (mismatch !== undefined) throw describe(`JSON body does not contain the expected subset. ${mismatch}`)
      return response
    },
  }
  return response
}

/**
 * An in-process test client over any `(Request) => Promise<Response>`, typically `kernel.fetch`.
 * Responses are read once, so assertions are synchronous.
 */
export function createTestClient(
  fetchLike: (request: Request, options?: { readonly remoteAddress?: string }) => Promise<Response>,
  defaults: { readonly baseUrl?: string; readonly headers?: HeadersInput } = {},
): TestClient {
  return makeClient(fetchLike, defaults)
}

/** Internal factory that enables createTestApp's per-instance actingAs bridge. */
export function createTestAppClient(
  fetchLike: (request: Request, options?: { readonly remoteAddress?: string }) => Promise<Response>,
  actingAsHandler: ActingAsHandler,
): TestClient {
  return makeClient(fetchLike, {}, undefined, actingAsHandler)
}

/** Stores each `Set-Cookie` pair; a cookie is removed on `Max-Age` ≤ 0, or on a past `Expires` when there is no `Max-Age`. */
function storeCookies(jar: CookieJar, setCookies: readonly string[]): void {
  for (const line of setCookies) {
    const [pair = '', ...attributes] = line.split(';')
    const equals = pair.indexOf('=')
    if (equals === -1) continue
    const name = pair.slice(0, equals).trim()
    if (name === '') continue
    let maxAge: number | undefined
    let expires: number | undefined
    for (const attribute of attributes) {
      const at = attribute.indexOf('=')
      const key = (at === -1 ? attribute : attribute.slice(0, at)).trim().toLowerCase()
      const attrValue = at === -1 ? '' : attribute.slice(at + 1).trim()
      if (key === 'max-age' && /^-?\d+$/.test(attrValue)) maxAge = Number(attrValue)
      else if (key === 'expires' && !Number.isNaN(Date.parse(attrValue))) expires = Date.parse(attrValue)
    }
    const expired = maxAge !== undefined ? maxAge <= 0 : expires !== undefined && expires <= Date.now()
    if (expired) jar.delete(name)
    else jar.set(name, pair.slice(equals + 1).trim())
  }
}

function decodeHtmlEntities(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&#x27;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

function parseAttributes(tag: string): Map<string, string | undefined> {
  const attrs = new Map<string, string | undefined>()
  const attrPattern = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  for (const match of tag.matchAll(attrPattern)) {
    const name = match[1]?.toLowerCase()
    if (name === undefined) continue
    const raw = match[2] ?? match[3] ?? match[4]
    attrs.set(name, raw === undefined ? undefined : decodeHtmlEntities(raw))
  }
  return attrs
}

function extractHiddenInput(html: string, field: string): string | undefined {
  for (const match of html.matchAll(/<input\b([^>]*?)>/gi)) {
    const attrs = parseAttributes(match[1] ?? '')
    if (attrs.get('type')?.toLowerCase() !== 'hidden') continue
    if (attrs.get('name') !== field) continue
    const value = attrs.get('value')
    if (value !== undefined) return value
  }
  return undefined
}

/** A cookie client on `jar` (a new one by default); `Path`, `Domain` and `Secure` are ignored. */
function cookieClient(
  fetchLike: Parameters<typeof createTestClient>[0],
  defaults: { readonly baseUrl?: string; readonly headers?: HeadersInput },
  jar: CookieJar = new Map(),
  actingAsHandler?: ActingAsHandler,
): CookieTestClient {
  const base = makeClient(fetchLike, defaults, jar)
  const csrfFrom = async (path: string, field = '_csrf'): Promise<string> => {
    const response = await base.get(path)
    const value = extractHiddenInput(response.text, field)
    if (value === undefined) {
      throw new Error(`csrfFrom: hidden input "${field}" not found in GET ${path} (status ${response.status})`)
    }
    return value
  }
  const postForm = async (path: string, form: Readonly<Record<string, string>>, options: PostFormOptions = {}): Promise<TestResponse> => {
    const { csrf, ...requestOptions } = options
    const payload: Record<string, string> = { ...form }
    if (typeof csrf === 'string') {
      payload['_csrf'] = csrf
    } else if (csrf !== undefined) {
      const field = csrf.field ?? '_csrf'
      payload[field] = await csrfFrom(csrf.from, field)
    }
    return base.post(path, { ...requestOptions, form: payload })
  }
  return {
    ...base,
    cookies: () => Object.fromEntries(jar),
    withHeaders: (headers) => cookieClient(fetchLike, { baseUrl: defaults.baseUrl, headers: mergeHeaders(defaults.headers, headers) }, jar, actingAsHandler),
    actingAs: async (user, options) => {
      if (actingAsHandler === undefined) throw new Error('actingAs() requires a CookieTestClient from createTestApp().')
      await actingAsHandler(user, options, (path, header, token) => base.post(path, { headers: { [header]: token } }))
    },
    csrfFrom,
    postForm,
  }
}

function makeClient(
  fetchLike: Parameters<typeof createTestClient>[0],
  defaults: { readonly baseUrl?: string; readonly headers?: HeadersInput },
  jar?: CookieJar,
  actingAsHandler?: ActingAsHandler,
): TestClient {
  const baseUrl = defaults.baseUrl ?? 'http://localhost'

  const send = async (method: string, path: string, options: TestRequestOptions = {}): Promise<{ readonly method: string; readonly path: string; readonly raw: Response }> => {
    const bodies = [options.json !== undefined, options.form !== undefined, options.multipart !== undefined, options.body !== undefined].filter(Boolean).length
    if (bodies > 1) throw new TypeError(`${method} ${path}: pass only one of "json", "form", "multipart" or "body"`)

    const headers = mergeHeaders(defaults.headers, options.headers)
    // A Cookie header the caller sets explicitly wins over the jar.
    const stored = jar !== undefined && jar.size > 0 ? [...jar].map(([name, value]) => `${name}=${value}`).join('; ') : ''
    if (stored !== '' && !headers.has('cookie')) headers.set('cookie', stored)
    let body: RequestInit['body'] | undefined
    if (options.json !== undefined) {
      body = JSON.stringify(options.json)
      if (!headers.has('content-type')) headers.set('content-type', 'application/json')
    } else if (options.form !== undefined) {
      body = new URLSearchParams(options.form).toString()
      if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded')
    } else if (options.multipart !== undefined) {
      const data = new FormData()
      for (const [key, value] of Object.entries(options.multipart.fields ?? {})) {
        data.append(key, value)
      }
      for (const file of options.multipart.files ?? []) {
        const bytes = typeof file.bytes === 'string' ? new TextEncoder().encode(file.bytes) : new Uint8Array(file.bytes)
        const blob = new Blob([bytes], { type: file.type ?? 'application/octet-stream' })
        data.append(file.field ?? 'file', blob, file.name)
      }
      body = data
    } else {
      body = options.body
    }

    const url = buildUrl(baseUrl, path, options.query)
    const init: RequestInit = { method: method.toUpperCase(), headers }
    if (body !== undefined) init.body = body
    if (options.signal !== undefined) init.signal = options.signal
    const target = new Request(url, init)
    const response = options.remoteAddress === undefined ? await fetchLike(target) : await fetchLike(target, { remoteAddress: options.remoteAddress })
    if (jar !== undefined) storeCookies(jar, response.headers.getSetCookie())
    return { method: init.method as string, path: `${url.pathname}${url.search}`, raw: response }
  }

  const request = async (method: string, path: string, options?: TestRequestOptions): Promise<TestResponse> => {
    const sent = await send(method, path, options)
    return toResponse(sent.method, sent.path, sent.raw)
  }

  return {
    get: (path, options) => request('GET', path, options),
    post: (path, options) => request('POST', path, options),
    put: (path, options) => request('PUT', path, options),
    patch: (path, options) => request('PATCH', path, options),
    delete: (path, options) => request('DELETE', path, options),
    request,
    stream: async (path, options) => (await send('GET', path, options)).raw,
    withHeaders: (headers) => createTestClient(fetchLike, { baseUrl, headers: mergeHeaders(defaults.headers, headers) }),
    withCookies: () => cookieClient(fetchLike, defaults, new Map(), actingAsHandler),
  }
}
