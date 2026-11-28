import { strict as assert } from 'node:assert'
import { randomBytes } from 'node:crypto'
import { connect } from 'node:net'
import type { Socket } from 'node:net'
import { describe, it } from 'node:test'
import { createApp } from '@factoria-js/core'
import type { Plugin } from '@factoria-js/core'
import { schema } from '@factoria-js/validator'
import { createHttpServer, formatSseEvent, http, sse, websockets, ws } from '../src/index.ts'
import type { Router } from '../src/index.ts'

const ORIGIN = 'https://app.example.test'

async function waitFor(check: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function start(plugins: Plugin[], routes?: (router: Router) => void) {
  const app = createApp({ name: 'rt', environment: 'test', debug: false, processEnv: {}, plugins: [http(), ...plugins] })
  await app.run()
  routes?.(app.container.make('http.router'))
  const server = await createHttpServer(app, { host: '127.0.0.1', port: 0 })
  const { port } = await server.listen()
  return {
    port,
    app,
    async [Symbol.asyncDispose]() {
      await app.shutdown('done')
      await server.close(1000)
    },
  }
}

/** A raw client: performs the handshake, then lets the test write arbitrary frames. */
async function rawClient(port: number, path = '/echo', origin = ORIGIN): Promise<{ socket: Socket; status: string; frames: () => Buffer }> {
  const socket = connect(port, '127.0.0.1')
  await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('error', reject))
  let received = Buffer.alloc(0)
  socket.on('data', (chunk: Buffer) => (received = Buffer.concat([received, chunk])))
  socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\nOrigin: ${origin}\r\n\r\n`)
  await waitFor(() => received.includes('\r\n\r\n'), 'handshake response')
  const end = received.indexOf('\r\n\r\n') + 4
  const status = received.subarray(0, received.indexOf('\r\n')).toString()
  const afterHead = () => received.subarray(end)
  return { socket, status, frames: afterHead }
}

function frame(opcode: number, payload: Buffer, { fin = true, masked = true } = {}): Buffer {
  const mask = randomBytes(4)
  const header = payload.length < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, (masked ? 0x80 : 0) | payload.length]) : Buffer.from([(fin ? 0x80 : 0) | opcode, (masked ? 0x80 : 0) | 126, payload.length >> 8, payload.length & 0xff])
  const body = Buffer.from(payload)
  if (masked) for (let index = 0; index < body.length; index++) body[index]! ^= mask[index & 3]!
  return Buffer.concat([header, masked ? mask : Buffer.alloc(0), body])
}

/** The close code in the first server frame that is a close frame. */
function closeCodeOf(bytes: Buffer): number | undefined {
  let offset = 0
  while (offset + 2 <= bytes.length) {
    const opcode = bytes[offset]! & 0x0f
    const length = bytes[offset + 1]! & 0x7f
    if (opcode === 0x8) return bytes.readUInt16BE(offset + 2)
    offset += 2 + length
  }
  return undefined
}

const echo = () => websockets({ routes: [ws('/echo', { origins: [ORIGIN], maxPayload: 1024, messagesPerSecond: 50, heartbeatMs: 0 }, { message: (socket, data) => socket.send(data as string | Uint8Array) })] })

describe('SSE', () => {
  it('formats events per the WHATWG spec', () => {
    assert.equal(formatSseEvent({ id: 3, event: 'tick', data: 'a\nb' }), 'event: tick\nid: 3\ndata: a\ndata: b\n\n')
    assert.equal(formatSseEvent({ data: { n: 1 } }), 'data: {"n":1}\n\n')
    assert.throws(() => formatSseEvent({ id: '1\n2', data: '' }), TypeError)
  })

  it('acceptance: an SSE client resumes from its last id', async () => {
    const events = [1, 2, 3, 4, 5].map((id) => ({ id, data: `event ${id}` }))
    await using server = await start([], (router) =>
      router.get('/events', (ctx) =>
        sse(ctx, async function* ({ lastEventId }) {
          for (const event of events) if (lastEventId === undefined || event.id > Number(lastEventId)) yield event
        }, { keepAliveMs: 0 }),
      ),
    )
    const read = async (headers: Record<string, string>) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/events`, { headers })
      assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
      return [...(await response.text()).matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]))
    }
    assert.deepEqual(await read({}), [1, 2, 3, 4, 5])
    assert.deepEqual(await read({ 'last-event-id': '2' }), [3, 4, 5], 'resumes after the last id it saw')
  })
})

describe('WebSocket', () => {
  it('echoes text and binary with the Node WebSocket client, and negotiates a subprotocol', async () => {
    await using server = await start([websockets({ routes: [ws('/echo', { origins: ['*'], protocols: ['chat.v1'], heartbeatMs: 0 }, { message: (socket, data) => socket.send(data as string | Uint8Array) })] })])
    const client = new WebSocket(`ws://127.0.0.1:${server.port}/echo`, ['chat.v2', 'chat.v1'])
    client.binaryType = 'arraybuffer'
    const received: unknown[] = []
    client.addEventListener('message', (event) => received.push(event.data))
    await new Promise((resolve, reject) => {
      client.addEventListener('open', resolve)
      client.addEventListener('error', reject)
    })
    assert.equal(client.protocol, 'chat.v1')
    client.send('héllo')
    client.send(new Uint8Array([1, 2, 3]))
    client.send('x'.repeat(70_000))
    await waitFor(() => received.length === 3, 'three echoes')
    assert.equal(received[0], 'héllo')
    assert.deepEqual([...new Uint8Array(received[1] as ArrayBuffer)], [1, 2, 3])
    assert.equal((received[2] as string).length, 70_000, '64-bit length frames')
    client.close(1000, 'bye')
    await new Promise((resolve) => client.addEventListener('close', resolve))
  })

  it('refuses a foreign Origin with 403 and a failed auth with 401 before the upgrade', async () => {
    await using server = await start([websockets({ routes: [ws('/echo', { origins: [ORIGIN], heartbeatMs: 0 }, {}), ws('/private', { origins: [ORIGIN], auth: (req) => req.headers.authorization === 'Bearer ok', heartbeatMs: 0 }, {})] })])
    assert.match((await rawClient(server.port, '/echo', 'https://evil.example')).status, / 403 /)
    assert.match((await rawClient(server.port, '/private')).status, / 401 /)
    const good = await rawClient(server.port, '/echo')
    assert.match(good.status, / 101 /)
    good.socket.destroy()
  })

  for (const [name, bytes, expected] of [
    ['unmasked client frame', frame(0x1, Buffer.from('hi'), { masked: false }), 1002],
    ['invalid UTF-8 text', frame(0x1, Buffer.from([0xc3, 0x28])), 1007],
    ['fragmented control frame', frame(0x9, Buffer.from('p'), { fin: false }), 1002],
    ['reserved opcode', frame(0x3, Buffer.from('x')), 1002],
    ['continuation without a message', frame(0x0, Buffer.from('x')), 1002],
    ['message over maxPayload', frame(0x1, Buffer.alloc(2000, 0x61)), 1009],
    ['invalid close code', frame(0x8, Buffer.from([0x03, 0xec])), 1002],
  ] as const) {
    it(`closes on ${name} with ${expected}`, async () => {
      await using server = await start([echo()])
      const client = await rawClient(server.port)
      try {
        client.socket.write(bytes)
        await waitFor(() => closeCodeOf(client.frames()) !== undefined, 'close frame')
        assert.equal(closeCodeOf(client.frames()), expected)
      } finally {
        client.socket.destroy()
      }
    })
  }

  it('reassembles fragmented messages and answers ping with pong', async () => {
    await using server = await start([echo()])
    const client = await rawClient(server.port)
    try {
      client.socket.write(Buffer.concat([frame(0x1, Buffer.from('he'), { fin: false }), frame(0x9, Buffer.from('ping!')), frame(0x0, Buffer.from('llo'))]))
      await waitFor(() => client.frames().includes('hello'), 'echo of the reassembled message')
      const bytes = client.frames()
      assert.equal(bytes[0]! & 0x0f, 0xa, 'pong comes first, between fragments')
      assert.equal(bytes.subarray(2, 7).toString(), 'ping!')
    } finally {
      client.socket.destroy()
    }
  })

  it('validates messages against a schema (invalid closes with 1008) and limits the message rate', async () => {
    const Message = schema.object({ text: schema.string().max(20) })
    const handled: string[] = []
    await using server = await start([websockets({ routes: [ws<{ text: string }>('/chat', { origins: [ORIGIN], schema: Message, messagesPerSecond: 3, heartbeatMs: 0 }, { message: (_socket, data) => void handled.push(data.text) })] })])
    const invalid = await rawClient(server.port, '/chat')
    try {
      invalid.socket.write(frame(0x1, Buffer.from('{"text":42}')))
      await waitFor(() => closeCodeOf(invalid.frames()) !== undefined, 'close frame')
      assert.equal(closeCodeOf(invalid.frames()), 1008)
    } finally {
      invalid.socket.destroy()
    }
    const flood = await rawClient(server.port, '/chat')
    try {
      for (let index = 0; index < 5; index++) flood.socket.write(frame(0x1, Buffer.from('{"text":"hi"}')))
      await waitFor(() => closeCodeOf(flood.frames()) !== undefined, 'close frame')
      assert.equal(closeCodeOf(flood.frames()), 1008)
      await waitFor(() => handled.length === 3, 'three handled messages')
      assert.deepEqual(handled, ['hi', 'hi', 'hi'], 'messages under the limit were handled; the rest were not')
    } finally {
      flood.socket.destroy()
    }
  })

  it('sends close 1001 to open sockets on shutdown', async () => {
    const server = await start([echo()])
    const client = new WebSocket(`ws://127.0.0.1:${server.port}/echo`, { headers: { origin: ORIGIN } } as never)
    let code: number | undefined
    client.addEventListener('close', (event) => (code = event.code))
    await new Promise((resolve) => client.addEventListener('open', resolve))
    await server[Symbol.asyncDispose]()
    await waitFor(() => code !== undefined, 'client close event')
    assert.equal(code, 1001)
  })
})
