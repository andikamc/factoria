import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'
import { create } from '@bufbuild/protobuf'
import { createClient } from '@connectrpc/connect'
import { createConnectTransport, createGrpcTransport, createGrpcWebTransport } from '@connectrpc/connect-node'
import { createApp } from '@factoria-js/core'
import { createHttpServer, http } from '@factoria-js/http'
import { GreetRequestSchema, GreetService, grpc } from '../src/index.ts'

const run = promisify(execFile)

async function withServer(
  options: { readonly http2Port?: number },
  body: (ports: { readonly http: number; readonly http2: number | undefined }) => Promise<void>,
): Promise<void> {
  const app = createApp({
    name: 'grpc-test',
    environment: 'test',
    debug: false,
    processEnv: {},
    plugins: [
      http(),
      grpc({
        ...options,
        routes: (router) =>
          router.service(GreetService, {
            greet: (request) => ({ greeting: `Hello, ${request.name}!` }),
          }),
      }),
    ],
  })
  await app.run()
  const server = await createHttpServer(app, { host: '127.0.0.1', port: 0 })
  try {
    const address = await server.listen()
    await body({ http: address.port, http2: app.container.make('grpc').http2Address()?.port })
  } finally {
    await server.close()
    await app.shutdown()
  }
}

describe('@factoria-js/grpc', () => {
  it('answers curl with JSON on the Connect protocol', async (context) => {
    // The acceptance is "curl with JSON calls a sample service", so this uses the real curl binary.
    // Minimal images (Alpine CI runners) may not ship one: skip with the reason, never fake it.
    try {
      await run('curl', ['--version'])
    } catch {
      context.skip('curl is not installed on this machine')
      return
    }
    await withServer({}, async ({ http: port }) => {
      const { stdout } = await run('curl', [
        '--silent',
        '--show-error',
        '--fail',
        '--header',
        'Content-Type: application/json',
        '--data',
        '{"name":"Ann"}',
        `http://127.0.0.1:${port}/factoria.example.v1.GreetService/Greet`,
      ])
      assert.deepEqual(JSON.parse(stdout), { greeting: 'Hello, Ann!' })
    })
  })

  it('serves Connect and gRPC-Web clients on the HTTP port', async () => {
    await withServer({}, async ({ http: port }) => {
      const baseUrl = `http://127.0.0.1:${port}`
      for (const transport of [createConnectTransport({ baseUrl, httpVersion: '1.1' }), createGrpcWebTransport({ baseUrl, httpVersion: '1.1' })]) {
        const response = await createClient(GreetService, transport).greet(create(GreetRequestSchema, { name: 'Bo' }))
        assert.equal(response.greeting, 'Hello, Bo!')
      }
    })
  })

  it('serves native gRPC over HTTP/2 on http2Port', async () => {
    await withServer({ http2Port: 0 }, async ({ http2 }) => {
      assert.ok(http2 !== undefined && http2 > 0)
      const transport = createGrpcTransport({ baseUrl: `http://127.0.0.1:${http2}` })
      const response = await createClient(GreetService, transport).greet({ name: 'Cy' })
      assert.equal(response.greeting, 'Hello, Cy!')
    })
  })

  it('leaves other routes to the kernel and has no HTTP/2 listener by default', async () => {
    await withServer({}, async ({ http: port, http2 }) => {
      assert.equal(http2, undefined)
      const response = await fetch(`http://127.0.0.1:${port}/nothing-here`)
      assert.equal(response.status, 404)
      await response.arrayBuffer()
    })
  })
})
