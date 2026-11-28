import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createBootstrapSseBuffer } from '../src/index.ts'
import { createTestServer } from './helpers.ts'

const isE501 = (error: unknown): boolean => isFactoriaError(error) && error.code === 'FCT_E501'

describe('createBootstrapSseBuffer', () => {
  it('holds frames, then commits 200 with the held frames before the live source', async () => {
    const server = await createTestServer({
      register: (router) =>
        router.get('/s', (ctx) => {
          const buffer = createBootstrapSseBuffer()
          buffer.pushComment('handshake')
          buffer.push({ event: 'ping', data: '' })
          assert.equal(buffer.frameCount, 2)
          return buffer.commit(ctx, async function* () {
            yield { id: 1, data: { token: 'hi' } }
          }, { keepAliveMs: 0 })
        }),
    })
    const response = await server.kernel.fetch(new Request('http://localhost/s'))
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
    assert.equal(await response.text(), ': handshake\n\nevent: ping\ndata: \n\nid: 1\ndata: {"token":"hi"}\n\n')
  })

  it('refuses frames past maxFrames and maxBytes with FCT_E501', () => {
    const byFrames = createBootstrapSseBuffer({ maxFrames: 2 })
    byFrames.pushComment('a')
    byFrames.pushComment('b')
    assert.throws(() => byFrames.pushComment('c'), isE501)
    assert.equal(byFrames.frameCount, 2)

    const byBytes = createBootstrapSseBuffer({ maxBytes: 10 })
    byBytes.pushComment('12345')
    assert.throws(() => byBytes.pushComment('x'), isE501)
    assert.equal(byBytes.byteCount, Buffer.byteLength(': 12345\n\n'))
  })

  it('abort() drops the held frames so the caller can fail over; the buffer then refuses work', () => {
    const buffer = createBootstrapSseBuffer()
    buffer.push({ data: 'partial' })
    buffer.abort()
    assert.deepEqual([buffer.frameCount, buffer.byteCount, buffer.settled], [0, 0, true])
    assert.throws(() => buffer.push({ data: 'late' }), isE501)
  })

  it('commits only once', async () => {
    const server = await createTestServer({
      register: (router) =>
        router.get('/s', (ctx) => {
          const buffer = createBootstrapSseBuffer()
          const first = buffer.commit(ctx, undefined, { keepAliveMs: 0 })
          assert.throws(() => buffer.commit(ctx), isE501)
          return first
        }),
    })
    assert.equal((await server.kernel.fetch(new Request('http://localhost/s'))).status, 200)
  })

  it('validates its limits', () => {
    assert.throws(() => createBootstrapSseBuffer({ maxFrames: 0 }), RangeError)
    assert.throws(() => createBootstrapSseBuffer({ maxBytes: 1.5 }), RangeError)
  })
})
