import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

/** One request received by `fakeHttpServer`. */
export interface RecordedRequest {
  readonly method: string
  readonly url: string
  readonly headers: Headers
  readonly body: Uint8Array
}

export interface FakeHttpServer {
  /** Base URL, `http://127.0.0.1:<port>`. */
  readonly url: string
  /** Every request received so far, in arrival order. */
  readonly requests: readonly RecordedRequest[]
  /** Stops the server and waits until its open connections have closed. */
  close(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

type Handler = (request: Request) => Response | Promise<Response>

const notFound: Handler = () => new Response('Not found', { status: 404 })

function toHeaders(raw: IncomingMessage['headers']): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue
    for (const entry of Array.isArray(value) ? value : [value]) headers.append(name, entry)
  }
  return headers
}

function readBody(message: IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    message.on('data', (chunk: Buffer) => chunks.push(chunk))
    message.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))))
    message.on('error', reject)
  })
}

/**
 * A real HTTP server on 127.0.0.1 with a random port, for tests that call out over HTTP. Each request is recorded
 * and passed to `handler` as a Fetch `Request`; without a handler every request gets 404.
 */
export async function fakeHttpServer(handler: Handler = notFound): Promise<FakeHttpServer> {
  const requests: RecordedRequest[] = []
  const server: Server = createServer(async (message, response) => {
    const body = await readBody(message)
    const headers = toHeaders(message.headers)
    const method = message.method ?? 'GET'
    const url = message.url ?? '/'
    requests.push({ method, url, headers, body })
    const init: RequestInit = { method, headers }
    if (method !== 'GET' && method !== 'HEAD') init.body = body
    const answer = await handler(new Request(`http://127.0.0.1${url}`, init))
    response.writeHead(answer.status, Object.fromEntries(answer.headers))
    response.end(new Uint8Array(await answer.arrayBuffer()))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const { port } = server.address() as AddressInfo
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    closing ??= new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
      server.closeAllConnections()
    })
    return closing
  }
  return { url: `http://127.0.0.1:${port}`, requests, close, [Symbol.asyncDispose]: close }
}
