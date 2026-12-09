import assert from 'node:assert/strict'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { describe, it } from 'node:test'
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from 'node:zlib'
import { FactoriaError } from '@factoria-js/core'
import { compressResponse, negotiateEncoding, resolveServerConfig, toResponse } from '../src/index.ts'
import { createResponseHelpers } from '../src/response.ts'
import type { HttpSpanInfo, Router, ServerConfig } from '../src/index.ts'
import { createTestServer } from './helpers.ts'

const BIG = 'factoria '.repeat(600)

const withBig = (router: Router): void => {
  router.get('/big', () => new Response(BIG, { headers: { 'content-type': 'text/plain', 'content-length': String(BIG.length) } }))
}

async function fetchWith(acceptEncoding: string | null, config?: ServerConfig, register: (router: Router) => void = withBig, path = '/big', method = 'GET'): Promise<Response> {
  const server = await createTestServer({ register, ...(config === undefined ? {} : { config }) })
  return server.request(path, { method, headers: acceptEncoding === null ? {} : { 'accept-encoding': acceptEncoding } })
}

const bytes = async (response: Response): Promise<Buffer> => Buffer.from(await response.arrayBuffer())

describe('compression', () => {
  it('leaves in-memory responses under the threshold uncompressed and compresses those at or over it', async () => {
    const small = 'pong'
    const large = 'x'.repeat(1024)
    const accept = 'zstd, br, gzip'
    const cases: readonly [string, () => Response, string][] = [
      ['toResponse string', () => toResponse(small), small],
      ['toResponse JSON', () => toResponse({ id: 1 }), '{"id":1}'],
      ['response.json', () => createResponseHelpers().json({ id: 1 }), '{"id":1}'],
      ['response.text', () => createResponseHelpers().text(small), small],
    ]
    for (const [label, build, text] of cases) {
      const server = await createTestServer({ register: (router) => router.get('/x', () => build()) })
      const response = await server.request('/x', { headers: { 'accept-encoding': accept } })
      assert.equal(response.headers.get('content-encoding'), null, `${label} under threshold`)
      assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(text, 'utf8')), `${label} content-length`)
      assert.equal(await response.text(), text, label)
    }

    const overServer = await createTestServer({ register: (router) => router.get('/x', () => toResponse(large)) })
    const over = await overServer.request('/x', { headers: { 'accept-encoding': accept } })
    assert.equal(over.headers.get('content-encoding'), 'zstd')
    assert.equal(zstdDecompressSync(await bytes(over)).toString(), large)
  })

  it('Accept-Encoding: zstd yields Content-Encoding: zstd; a JPEG is sent uncompressed', async () => {
    const zstd = await fetchWith('zstd')
    assert.equal(zstd.headers.get('content-encoding'), 'zstd')
    assert.equal(zstdDecompressSync(await bytes(zstd)).toString(), BIG)

    const jpeg = Buffer.alloc(4096, 7)
    const image = await fetchWith('zstd, br, gzip', undefined, (router) => router.get('/img', () => new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } })), '/img')
    assert.equal(image.headers.get('content-encoding'), null)
    assert.deepEqual(await bytes(image), jpeg)
  })

  it('br and gzip decode to the original', async () => {
    const br = await fetchWith('br')
    assert.equal(br.headers.get('content-encoding'), 'br')
    assert.equal(brotliDecompressSync(await bytes(br)).toString(), BIG)
    const gzip = await fetchWith('gzip')
    assert.equal(gzip.headers.get('content-encoding'), 'gzip')
    assert.equal(gunzipSync(await bytes(gzip)).toString(), BIG)
  })

  it('honours q-values, q=0, * and the server order on ties', async () => {
    assert.equal((await fetchWith('gzip, br, zstd')).headers.get('content-encoding'), 'zstd')
    assert.equal((await fetchWith('gzip;q=1.0, br;q=0.5, zstd;q=0.1')).headers.get('content-encoding'), 'gzip')
    assert.equal((await fetchWith('zstd;q=0, br;q=0')).headers.get('content-encoding'), null)
    assert.equal((await fetchWith('zstd;q=0, *')).headers.get('content-encoding'), 'br')
    assert.equal((await fetchWith('*')).headers.get('content-encoding'), 'zstd')
    assert.equal((await fetchWith('identity')).headers.get('content-encoding'), null)
    assert.equal((await fetchWith(null)).headers.get('content-encoding'), null)
  })

  it('negotiateEncoding handles odd headers without throwing', () => {
    const offered = ['zstd', 'br', 'gzip'] as const
    assert.equal(negotiateEncoding(null, offered), undefined)
    assert.equal(negotiateEncoding('', offered), undefined)
    assert.equal(negotiateEncoding('GZIP', offered), 'gzip')
    assert.equal(negotiateEncoding(' br ; q=abc', offered), 'br')
    assert.equal(negotiateEncoding('br;q=5, gzip;q=1', offered), 'br')
    assert.equal(negotiateEncoding(',,gzip', offered), 'gzip')
    assert.equal(negotiateEncoding('gzip, gzip;q=0', offered), 'gzip')
    assert.equal(negotiateEncoding('zstd', []), undefined)
    assert.equal(negotiateEncoding('zstd', ['gzip']), undefined)
  })

  it('skips SSE, small bodies, no-transform, existing content-encoding and HEAD', async () => {
    const sse = await fetchWith('gzip', undefined, (r) => r.get('/big', () => new Response(BIG, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })))
    assert.equal(sse.headers.get('content-encoding'), null)

    const small = await fetchWith('gzip', undefined, (r) => r.get('/big', () => new Response('tiny', { headers: { 'content-length': '4' } })))
    assert.equal(small.headers.get('content-encoding'), null)
    assert.equal(await small.text(), 'tiny')

    const noTransform = await fetchWith('gzip', undefined, (r) => r.get('/big', () => new Response(BIG, { headers: { 'cache-control': 'public, No-Transform' } })))
    assert.equal(noTransform.headers.get('content-encoding'), null)
    assert.equal(await noTransform.text(), BIG)

    const already = await fetchWith('gzip', undefined, (r) => r.get('/big', () => new Response(BIG, { headers: { 'content-encoding': 'identity' } })))
    assert.equal(already.headers.get('content-encoding'), 'identity')
    assert.equal(await already.text(), BIG)

    const head = await fetchWith('gzip', undefined, withBig, '/big', 'HEAD')
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-encoding'), null)
    assert.equal(await head.text(), '')
  })

  it('skips already-compressed media types but compresses SVG', async () => {
    const skip = ['video/mp4', 'audio/mpeg', 'font/woff2', 'application/pdf', 'application/zip', 'application/octet-stream']
    for (const type of skip) {
      const response = await fetchWith('gzip', undefined, (r) => r.get('/big', () => new Response(BIG, { headers: { 'content-type': type } })))
      assert.equal(response.headers.get('content-encoding'), null, type)
      await response.arrayBuffer()
    }
    const svg = await fetchWith('gzip', undefined, (r) => r.get('/big', () => new Response(BIG, { headers: { 'content-type': 'image/svg+xml' } })))
    assert.equal(svg.headers.get('content-encoding'), 'gzip')
    await svg.arrayBuffer()
  })

  it('204 and 304 are never compressed', () => {
    for (const status of [204, 304]) {
      const response = new Response(null, { status })
      assert.equal(compressResponse(response, 'gzip', 0), response)
    }
    const informational = { body: new ReadableStream(), status: 103, headers: new Headers() } as unknown as Response
    assert.equal(compressResponse(informational, 'gzip', 0), informational)
  })

  it('sets vary (appending to an existing value) and drops content-length', async () => {
    const plain = await fetchWith('gzip')
    assert.equal(plain.headers.get('content-length'), null)
    assert.match(plain.headers.get('vary') ?? '', /accept-encoding/)
    await plain.arrayBuffer()

    const appended = await fetchWith('gzip', undefined, (r) => r.get('/big', () => new Response(BIG, { headers: { vary: 'Origin' } })))
    assert.equal(appended.headers.get('vary'), 'Origin, accept-encoding')
    await appended.arrayBuffer()

    const already = await fetchWith('gzip', undefined, (r) => r.get('/big', () => new Response(BIG, { headers: { vary: 'Accept-Encoding, Origin' } })))
    assert.equal(already.headers.get('vary'), 'Accept-Encoding, Origin')
    await already.arrayBuffer()
  })

  it('weakens a strong etag when compressing', async () => {
    const strong = await fetchWith('gzip', undefined, (r) => r.get('/big', () => new Response(BIG, { headers: { etag: '"abc"' } })))
    assert.equal(strong.headers.get('etag'), 'W/"abc"')
    await strong.arrayBuffer()
    const weak = await fetchWith('gzip', undefined, (r) => r.get('/big', () => new Response(BIG, { headers: { etag: 'W/"abc"' } })))
    assert.equal(weak.headers.get('etag'), 'W/"abc"')
    await weak.arrayBuffer()
  })

  it('compression: false disables it; a custom encoding list and threshold apply', async () => {
    assert.equal((await fetchWith('zstd', { compression: false })).headers.get('content-encoding'), null)
    assert.equal((await fetchWith('zstd, gzip', { compression: { encodings: ['gzip'] } })).headers.get('content-encoding'), 'gzip')
    const small = await fetchWith('gzip', { compression: { threshold: 10 } }, (r) => r.get('/big', () => new Response('x'.repeat(50), { headers: { 'content-length': '50' } })))
    assert.equal(small.headers.get('content-encoding'), 'gzip')
    await small.arrayBuffer()
  })

  it('resolveServerConfig fills defaults and rejects invalid compression options with FCT_E011', () => {
    assert.deepEqual(resolveServerConfig({}).compression, { encodings: ['zstd', 'br', 'gzip'], threshold: 1024 })
    assert.equal(resolveServerConfig({ compression: false }).compression, false)
    assert.throws(() => resolveServerConfig({ compression: { encodings: ['deflate' as 'gzip'] } }), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E011')
    assert.throws(() => resolveServerConfig({ compression: { threshold: -1 } }), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E011')
    assert.throws(() => resolveServerConfig({ compression: { threshold: 1.5 } }), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E011')
  })

  it('compresses a streamed body incrementally without buffering it', async () => {
    const chunks = Array.from({ length: 5 }, (_, index) => `chunk-${index}-`.repeat(200))
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const server = await createTestServer({
      register: (router) =>
        router.get('/stream', () => {
          const encoder = new TextEncoder()
          let sent = 0
          return new Response(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                if (sent === 3) await gate
                if (sent === chunks.length) return controller.close()
                controller.enqueue(encoder.encode(chunks[sent++] as string))
              },
            }),
            { headers: { 'content-type': 'text/plain' } },
          )
        }),
    })
    const response = await server.request('/stream', { headers: { 'accept-encoding': 'gzip' } })
    assert.equal(response.headers.get('content-encoding'), 'gzip')
    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    const parts: Buffer[] = []
    // The source is held back after 3 chunks; the encoder must still emit before the stream ends.
    const first = await Promise.race([reader.read(), new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1500))])
    release?.()
    if (first !== 'timeout' && first.value !== undefined) parts.push(Buffer.from(first.value))
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(Buffer.from(value))
    }
    assert.equal(gunzipSync(Buffer.concat(parts)).toString(), chunks.join(''))
  })
})

interface Captured {
  readonly span: HttpSpanInfo
  readonly phase: string
}

/** Subscribes with `node:diagnostics_channel` only and records a copy of the span at `asyncEnd`. */
async function traced(run: () => Promise<unknown>): Promise<{ asyncEnd: HttpSpanInfo[]; errors: Captured[] }> {
  const asyncEnd: HttpSpanInfo[] = []
  const errors: Captured[] = []
  const onEnd = (message: unknown): void => {
    const span = (message as { span: HttpSpanInfo }).span
    asyncEnd.push(structuredClone(span))
  }
  const onError = (message: unknown): void => {
    errors.push({ phase: 'error', span: structuredClone((message as { span: HttpSpanInfo }).span) })
  }
  subscribe('tracing:factoria:http.request:asyncEnd', onEnd)
  subscribe('tracing:factoria:http.request:error', onError)
  try {
    await run()
  } finally {
    unsubscribe('tracing:factoria:http.request:asyncEnd', onEnd)
    unsubscribe('tracing:factoria:http.request:error', onError)
  }
  return { asyncEnd, errors }
}

describe('span naming', () => {
  it('span is GET /users/:id, not the raw path', async () => {
    const server = await createTestServer({ register: (router) => router.get('/users/:id', () => 'ok') })
    const { asyncEnd, errors } = await traced(() => server.request('/users/42?secret=1'))
    assert.equal(asyncEnd.length, 1)
    const span = asyncEnd[0] as HttpSpanInfo
    assert.equal(span.name, 'GET /users/:id')
    assert.equal(span.kind, 'server')
    assert.equal(span.attributes['http.route'], '/users/:id')
    assert.equal(span.attributes['url.path'], '/users/42')
    assert.equal(span.attributes['url.scheme'], 'http')
    assert.equal(span.attributes['http.request.method'], 'GET')
    assert.equal(span.attributes['http.response.status_code'], 200)
    assert.equal(span.status, 'unset')
    assert.equal(errors.length, 0)
  })

  it('404 keeps the bare method name, has no route and is not an error', async () => {
    const server = await createTestServer({ register: (router) => router.get('/users/:id', () => 'ok') })
    const { asyncEnd, errors } = await traced(() => server.request('/nope'))
    const span = asyncEnd[0] as HttpSpanInfo
    assert.equal(span.name, 'GET')
    assert.equal('http.route' in span.attributes, false)
    assert.equal(span.attributes['http.response.status_code'], 404)
    assert.equal(span.status, 'unset')
    assert.equal(errors.length, 0)
  })

  it('422 is not a span error', async () => {
    const server = await createTestServer({
      register: (router) => router.get('/v', () => { throw new FactoriaError('FCT_E042', 'invalid') }),
    })
    const { asyncEnd, errors } = await traced(() => server.request('/v'))
    const span = asyncEnd[0] as HttpSpanInfo
    assert.equal(span.attributes['http.response.status_code'], 422)
    assert.equal(span.status, 'unset')
    assert.equal('error.type' in span.attributes, false)
    assert.equal(errors.length, 0)
  })

  it('a throwing handler gives 500, status error, error.type "500" and an error event', async () => {
    const server = await createTestServer({ register: (router) => router.get('/boom', () => { throw new Error('x') }) })
    const { asyncEnd, errors } = await traced(() => server.request('/boom'))
    const span = asyncEnd[0] as HttpSpanInfo
    assert.equal(span.name, 'GET /boom')
    assert.equal(span.attributes['http.response.status_code'], 500)
    assert.equal(span.attributes['error.type'], '500')
    assert.equal(span.status, 'error')
    assert.equal(errors.length, 1)
    assert.equal((errors[0] as Captured).span.status, 'error')
  })

  it('a request timeout (503) is a span error', async () => {
    const server = await createTestServer({
      config: { requestTimeout: 20 },
      register: (router) => router.get('/slow', async ({ signal }) => {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        return 'late'
      }),
    })
    const { asyncEnd, errors } = await traced(() => server.request('/slow'))
    const span = asyncEnd[0] as HttpSpanInfo
    assert.equal(span.attributes['http.response.status_code'], 503)
    assert.equal(span.status, 'error')
    assert.equal(errors.length, 1)
  })

  it('a client abort mid-handler is not a span error', async () => {
    let started: (() => void) | undefined
    const running = new Promise<void>((resolve) => {
      started = resolve
    })
    const server = await createTestServer({
      register: (router) => router.get('/wait', async ({ signal }) => {
        started?.()
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        throw new Error('aborted by client')
      }),
    })
    const controller = new AbortController()
    const { asyncEnd, errors } = await traced(async () => {
      const pending = server.kernel.fetch(new Request('http://localhost/wait'), { signal: controller.signal })
      await running
      controller.abort()
      await pending
    })
    const span = asyncEnd[0] as HttpSpanInfo
    assert.equal(span.status, 'unset')
    assert.equal('error.type' in span.attributes, false)
    assert.equal(errors.length, 0)
  })

  it('works without subscribers and still compresses a traced response', async () => {
    const server = await createTestServer({ register: withBig })
    const { asyncEnd } = await traced(async () => {
      const response = await server.request('/big', { headers: { 'accept-encoding': 'gzip' } })
      assert.equal(response.headers.get('content-encoding'), 'gzip')
      await response.arrayBuffer()
    })
    assert.equal(asyncEnd.length, 1)
  })
})
