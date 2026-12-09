import { FactoriaError, traceCarrier } from '@factoria-js/core'
import { createCircuits } from './circuit-breaker.ts'
import type { CircuitState, RequestBody, FakeResponder, FakeTable, HttpClient, HttpClientOptions, RecordedRequest, RequestOptions, RetryOptions, TransportOptions } from './contracts.ts'
import { parseProxyUrl, shouldBypassProxy } from './proxy.ts'
import { assertUserUrlShape, defaultResolver, sanitizeUrl, vetUserUrl } from './ssrf.ts'
import { nodeTransport } from './transport.ts'

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_CONCURRENCY = 8
const DEFAULT_MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
/** Headers that must not follow a redirect to another origin. */
const SENSITIVE_HEADERS = ['authorization', 'cookie', 'proxy-authorization', 'x-api-key', 'api-key', 'x-auth-token', 'x-access-token']
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024
/** Methods retried by default; anything else needs an `Idempotency-Key` header or an explicit `retries.methods`. */
const IDEMPOTENT_METHODS = ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE', 'TRACE']

interface CompiledFake {
  readonly pattern: RegExp
  readonly responder: FakeResponder
}

function compilePattern(pattern: string): RegExp {
  let source = pattern
  if (!pattern.includes('*')) {
    try {
      source = new URL(pattern).href
    } catch {
      // Not a URL: match the text as written.
    }
  }
  const escaped = source.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')
  return new RegExp(`^${escaped}$`, 's')
}

function respond(responder: FakeResponder, request: Request): Response | Promise<Response> {
  if (responder instanceof Response) return responder.clone()
  if (typeof responder === 'function') return responder(request)
  const headers = new Headers(responder.headers)
  let body: string | null = responder.body ?? null
  if (responder.json !== undefined) {
    body = JSON.stringify(responder.json)
    if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  }
  const status = responder.status ?? 200
  return new Response(status === 204 || status === 205 || status === 304 ? null : body, { status, headers })
}

/** Counting semaphore: at most `limit` holders, the rest wait in arrival order. */
function createPool(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  const max = Math.max(1, Math.floor(limit))
  let active = 0
  const waiting: Array<() => void> = []
  const release = (): void => {
    const next = waiting.shift()
    if (next === undefined) active -= 1
    else next()
  }
  return async (task) => {
    if (active < max) active += 1
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      return await task()
    } finally {
      release()
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(signal.reason)
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function normalizeHost(host: string): string {
  const trimmed = host.trim().toLowerCase()
  const unbracketed = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  return unbracketed.endsWith('.') ? unbracketed.slice(0, -1) : unbracketed
}

function isAllowedHost(url: URL, allowedHosts: readonly string[]): boolean {
  const host = normalizeHost(url.hostname)
  if (host === '') return false
  for (const pattern of allowedHosts) {
    const normalized = normalizeHost(pattern)
    if (normalized === '') continue
    if (normalized.startsWith('*.')) {
      const base = normalized.slice(2)
      if (base !== '' && host.endsWith(`.${base}`) && host.length > base.length + 1) return true
    } else if (host === normalized) {
      return true
    }
  }
  return false
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (header === null) return undefined
  const trimmed = header.trim()
  if (trimmed === '') return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : undefined
  }
  const timestamp = Date.parse(trimmed)
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined
}

function buildUrl(input: string, baseUrl: string | undefined, query: RequestOptions['query']): URL {
  let url: URL
  try {
    url = baseUrl === undefined || /^[a-z][a-z0-9+.-]*:/i.test(input) ? new URL(input) : new URL(input.replace(/^\/+/, ''), baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`)
  } catch (cause) {
    throw new FactoriaError('FCT_E106', 'Outbound request refused: the URL is not valid.', { meta: { url: sanitizeUrl(input) }, cause })
  }
  if (query !== undefined) {
    for (const [name, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(name, String(value))
  }
  return url
}

function assertByteCap(value: number | undefined, label: string): void {
  if (value !== undefined && !(Number.isSafeInteger(value) && value > 0)) throw new TypeError(`${label} must be a positive safe integer.`)
}

/**
 * Enforces `cap` on the bytes actually read. A declared Content-Length above the cap is refused without reading
 * the body; otherwise the body is wrapped and fails with FCT_E107 once the running total exceeds the cap.
 */
async function capResponse(response: Response, cap: number | undefined, url: URL): Promise<Response> {
  if (cap === undefined) return response
  const safeUrl = sanitizeUrl(url)
  const tooLarge = (): FactoriaError => new FactoriaError('FCT_E107', `Outbound request failed: the response from ${safeUrl} is larger than ${cap} bytes.`, { meta: { url: safeUrl, limit: cap } })
  const declared = response.headers.get('content-length')
  if (declared !== null && Number(declared) > cap) {
    await response.body?.cancel()
    throw tooLarge()
  }
  if (response.body === null) return response
  const reader = response.body.getReader()
  let total = 0
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await reader.read()
      if (chunk.done) {
        controller.close()
        return
      }
      total += chunk.value.byteLength
      if (total > cap) {
        const error = tooLarge()
        await reader.cancel()
        controller.error(error)
        return
      }
      controller.enqueue(chunk.value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/** Creates an HTTP client over `fetch`-style requests. See the package README. */
export function createHttpClient(options: HttpClientOptions = {}): HttpClient {
  assertByteCap(options.maxResponseBytes, 'maxResponseBytes')
  const resolver = options.resolver ?? defaultResolver
  const transport = options.transport ?? nodeTransport
  const pool = createPool(options.concurrency ?? DEFAULT_CONCURRENCY)
  const fakes: CompiledFake[] = []
  const recorded: RecordedRequest[] = []
  let preventStray = false
  const circuits = options.circuitBreaker === undefined ? undefined : createCircuits(options.circuitBreaker)

  function circuitState(key: string): CircuitState
  function circuitState(): Readonly<Record<string, CircuitState>>
  function circuitState(key?: string): CircuitState | Readonly<Record<string, CircuitState>> {
    if (circuits === undefined) return key === undefined ? {} : 'closed'
    return key === undefined ? circuits.states() : circuits.state(key)
  }

  const retryPolicy = (override: Partial<RetryOptions> | undefined): RetryOptions => ({
    count: override?.count ?? options.retries?.count ?? 0,
    backoffMs: override?.backoffMs ?? options.retries?.backoffMs ?? [100],
    on: override?.on ?? options.retries?.on ?? [502, 503, 504],
    methods: (override?.methods ?? options.retries?.methods ?? IDEMPOTENT_METHODS).map((method) => method.toUpperCase()),
  })

  const record = async (request: Request, faked: boolean): Promise<void> => {
    const headers: Record<string, string> = {}
    request.headers.forEach((value, name) => {
      headers[name] = value
    })
    const body = request.body === null ? null : await request.clone().text()
    recorded.push({ method: request.method, url: request.url, headers, body, faked })
  }

  // Validated once, so a malformed client-level proxy fails at creation, not on the first request.
  if (options.proxyUrl !== undefined) parseProxyUrl(options.proxyUrl)

  /** The proxy for one hop: the request's, else the client's, unless `noProxy` matches the host. */
  const proxyFor = (url: URL, opts: RequestOptions): TransportOptions => {
    const proxyUrl = opts.proxyUrl === undefined ? options.proxyUrl : opts.proxyUrl ?? undefined
    if (proxyUrl === undefined) return {}
    if (opts.proxyUrl !== undefined && opts.proxyUrl !== null) parseProxyUrl(opts.proxyUrl)
    const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port)
    return shouldBypassProxy(url.hostname, port, opts.noProxy ?? options.noProxy ?? []) ? {} : { proxyUrl }
  }

  /** One hop: SSRF vetting (untrusted), fakes, then the network. Never follows redirects. */
  const hop = async (request: Request, untrusted: boolean, opts: RequestOptions): Promise<Response> => {
    const pinned = untrusted ? await vetUserUrl(new URL(request.url), resolver) : undefined
    const fake = fakes.find((entry) => entry.pattern.test(request.url))
    if (fake !== undefined) {
      await record(request, true)
      return respond(fake.responder, request)
    }
    if (preventStray) {
      const safeUrl = sanitizeUrl(request.url)
      throw new FactoriaError('FCT_E106', `Outbound request refused: ${request.method} ${safeUrl} was not faked.`, { meta: { url: safeUrl, method: request.method } })
    }
    await record(request, false)
    return transport(request, pinned, proxyFor(new URL(request.url), opts))
  }

  const exchange = async (
    start: URL,
    init: { method: string; headers: Headers; body: ArrayBuffer | undefined },
    opts: RequestOptions,
    untrusted: boolean,
    allowedHosts: readonly string[] | undefined,
    timeoutMs: number,
    sensitive: readonly string[],
    maxBytes: number | undefined,
  ): Promise<Response> => {
    const maxRedirects = opts.maxRedirects ?? options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
    let url = start
    let method = init.method
    let body = init.body
    const headers = new Headers(init.headers)
    for (let redirects = 0; ; redirects += 1) {
      if (allowedHosts !== undefined && !isAllowedHost(url, allowedHosts)) {
        throw new FactoriaError('FCT_E106', `Outbound request refused: host "${url.hostname}" is not in allowedHosts.`, {
          meta: { url: sanitizeUrl(url), host: url.hostname },
        })
      }
      // Vet the shape first: `Request` itself throws a plain TypeError for credentials in a URL.
      if (untrusted) assertUserUrlShape(url)
      const signals = [AbortSignal.timeout(timeoutMs), ...(opts.signal === undefined ? [] : [opts.signal])]
      const request = new Request(url, { method, headers, body: body === undefined ? null : body, redirect: 'manual', signal: AbortSignal.any(signals) })
      const response = await hop(request, untrusted, opts)
      const location = response.headers.get('location')
      if (!REDIRECT_STATUSES.has(response.status) || location === null) return capResponse(response, maxBytes, url)
      await response.body?.cancel()
      if (redirects >= maxRedirects) {
        throw new FactoriaError('FCT_E107', `Outbound request failed: more than ${maxRedirects} redirects.`, { meta: { url: sanitizeUrl(start) } })
      }
      const next = new URL(location, url)
      if (untrusted && url.protocol === 'https:' && next.protocol === 'http:') {
        throw new FactoriaError('FCT_E106', `Outbound request refused: redirect from ${sanitizeUrl(url)} to ${sanitizeUrl(next)} downgrades https to http.`, {
          meta: { url: sanitizeUrl(next), reason: 'redirect downgrades https to http' },
        })
      }
      if (next.origin !== url.origin) for (const name of sensitive) headers.delete(name)
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
        if (method !== 'HEAD') method = 'GET'
        body = undefined
        headers.delete('content-type')
        headers.delete('content-length')
      }
      url = next
    }
  }

  const send = async (input: string, opts: RequestOptions = {}): Promise<Response> => {
    const untrusted = opts.untrusted ?? options.untrusted ?? false
    const allowedHosts = opts.allowedHosts ?? options.allowedHosts
    const url = buildUrl(input, options.baseUrl, opts.query)
    const headers = new Headers({ ...options.headers, ...opts.headers })
    if (options.propagateTrace ?? !untrusted) {
      for (const [name, value] of Object.entries(traceCarrier() ?? {})) if (!headers.has(name)) headers.set(name, value)
    }
    let rawBody: RequestBody | null | undefined = opts.body
    if (opts.json !== undefined) {
      rawBody = JSON.stringify(opts.json)
      if (!headers.has('content-type')) headers.set('content-type', 'application/json')
    }
    const method = (opts.method ?? 'GET').toUpperCase()
    // Normalise once so retries and 307/308 redirects can replay the same bytes.
    const probe = new Request('http://probe.invalid/', { method: rawBody == null ? 'GET' : 'POST', headers, body: rawBody ?? null, duplex: 'half' } as RequestInit)
    const bytes = rawBody == null ? undefined : await probe.arrayBuffer()
    const prepared = rawBody == null ? headers : probe.headers
    const policy = retryPolicy(opts.retries)
    const timeoutMs = opts.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    assertByteCap(opts.maxResponseBytes, 'maxResponseBytes')
    const maxBytes = opts.maxResponseBytes ?? options.maxResponseBytes ?? (untrusted ? DEFAULT_MAX_RESPONSE_BYTES : undefined)
    const sensitive = [...SENSITIVE_HEADERS, ...(options.sensitiveHeaders ?? []), ...(opts.sensitiveHeaders ?? [])]
    // Retries replay the request bytes, so only idempotent methods, or requests that declare an Idempotency-Key, get them.
    const maxAttempts = policy.methods.includes(method) || prepared.has('idempotency-key') ? policy.count : 0

    const attempts = async (): Promise<Response> => {
      let lastError: unknown
      let nextDelayMs: number | undefined
      for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
        if (attempt > 0) {
          const fallback = policy.backoffMs[Math.min(attempt - 1, policy.backoffMs.length - 1)] ?? 0
          await sleep(nextDelayMs ?? fallback, opts.signal)
          nextDelayMs = undefined
        }
        try {
          const response = await exchange(url, { method, headers: prepared, body: bytes }, opts, untrusted, allowedHosts, timeoutMs, sensitive, maxBytes)
          if (attempt < maxAttempts && policy.on.includes(response.status)) {
            if (response.status === 429) {
              const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
              if (retryAfterMs !== undefined) {
                const maxBackoff = policy.backoffMs.length === 0 ? 0 : Math.max(...policy.backoffMs)
                nextDelayMs = Math.min(retryAfterMs, maxBackoff)
              }
            }
            await response.body?.cancel()
            lastError = new Error(`HTTP ${response.status}`)
            continue
          }
          return response
        } catch (error) {
          if (error instanceof FactoriaError && error.code !== 'FCT_E107') throw error
          if (opts.signal?.aborted === true) throw error
          lastError = error
        }
      }
      if (lastError instanceof FactoriaError) throw lastError
      throw new FactoriaError('FCT_E107', `Outbound request failed: ${method} ${url.origin}${url.pathname} did not succeed after ${maxAttempts + 1} attempt(s).`, {
        meta: { url: sanitizeUrl(url), attempts: maxAttempts + 1 },
        cause: lastError,
      })
    }
    return pool(() => (circuits === undefined ? attempts() : circuits.guard(url, attempts, opts.signal)))
  }

  const verb = (method: string) => (url: string, opts: RequestOptions = {}) => send(url, { ...opts, method })

  const client: HttpClient = {
    request: send,
    get: verb('GET'),
    post: verb('POST'),
    put: verb('PUT'),
    patch: verb('PATCH'),
    delete: verb('DELETE'),
    async json<T = unknown>(url: string, opts: RequestOptions = {}): Promise<T> {
      const response = await send(url, { ...opts, headers: { accept: 'application/json', ...opts.headers } })
      if (!response.ok) {
        await response.body?.cancel()
        const safeUrl = sanitizeUrl(buildUrl(url, options.baseUrl, opts.query))
        throw new FactoriaError('FCT_E107', `Outbound request failed: the server answered ${response.status}.`, { meta: { url: safeUrl, status: response.status } })
      }
      return (await response.json()) as T
    },
    userUrl: (url, opts = {}) => send(url, { ...opts, untrusted: true }),
    fake(table: FakeTable = {}) {
      for (const [pattern, responder] of Object.entries(table)) fakes.push({ pattern: compilePattern(pattern), responder })
      return client
    },
    preventStrayRequests() {
      preventStray = true
      return client
    },
    allowStrayRequests() {
      preventStray = false
      return client
    },
    recorded: () => [...recorded],
    clearRecorded() {
      recorded.length = 0
    },
    circuitState,
  }
  return client
}
