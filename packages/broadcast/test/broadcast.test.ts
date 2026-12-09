import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { createApp } from '@factoria-js/core'
import { database, sqlite } from '@factoria-js/database'
import { createHttpServer, http, sse, websockets, ws } from '@factoria-js/http'
import { broadcast, databaseBroadcast } from '../src/index.ts'

const ORIGIN = 'https://chat.example.test'

async function waitFor(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** One chat instance: WebSocket /chat joins the "room" channel; POSTed messages are broadcast. */
async function instance(file: string) {
  const app = createApp({
    name: 'chat',
    environment: 'test',
    debug: false,
    processEnv: {},
    plugins: [
      http(),
      database({ default: 'main', connections: { main: sqlite({ file }) } }),
      broadcast({ driver: ({ make }) => databaseBroadcast({ database: () => make('db'), pollMs: 20 }) }),
      websockets({
        routes: [
          ws<string>('/chat', { origins: [ORIGIN], heartbeatMs: 0 }, {
            open: (socket) => app.container.make('broadcast').join('room', socket),
            message: (_socket, text) => app.container.make('broadcast').publish('room', 'message', { text }),
            close: (socket) => app.container.make('broadcast').leave('room', socket),
          }),
        ],
      }),
    ],
  })
  await app.run()
  app.container.make('http.router').get('/events', (ctx) => sse(ctx, (context) => app.container.make('broadcast').toSse('room', context), { keepAliveMs: 0 }))
  const server = await createHttpServer(app, { host: '127.0.0.1', port: 0 })
  const { port } = await server.listen()
  return {
    port,
    async close() {
      await app.shutdown('done')
      await server.close(1000)
    },
  }
}

it('acceptance: a sample chat works across two instances (WebSocket and SSE)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fct-broadcast-'))
  const file = join(dir, 'chat.db')
  const one = await instance(file)
  const two = await instance(file)
  const sockets: WebSocket[] = []
  const abort = new AbortController()
  try {
    const open = (port: number) =>
      new Promise<WebSocket>((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/chat`, { headers: { origin: ORIGIN } } as never)
        sockets.push(socket)
        socket.addEventListener('open', () => resolve(socket))
        socket.addEventListener('error', reject)
      })
    const alice = await open(one.port)
    const bob = await open(two.port)
    const bobReceived: unknown[] = []
    bob.addEventListener('message', (event) => bobReceived.push(JSON.parse(String(event.data))))

    // An SSE client on instance two as well.
    const response = await fetch(`http://127.0.0.1:${two.port}/events`, { signal: abort.signal })
    const reader = response.body!.getReader()
    let sseText = ''
    const pump = (async () => {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        sseText += new TextDecoder().decode(value)
      }
    })().catch(() => undefined)

    // Give the SSE subscription a moment to register, bounded by the poll below.
    await new Promise((resolve) => setTimeout(resolve, 50))
    alice.send('hello from instance one')
    await waitFor(() => bobReceived.length === 1, 'bob (instance two) to receive alice message')
    assert.deepEqual(bobReceived[0], { event: 'message', payload: { text: 'hello from instance one' } })
    await waitFor(() => sseText.includes('hello from instance one'), 'the SSE client on instance two')
    assert.match(sseText, /^id: \d+$/m, 'SSE events carry ids for resume')
    abort.abort()
    await pump
  } finally {
    for (const socket of sockets) socket.close()
    await one.close()
    await two.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
