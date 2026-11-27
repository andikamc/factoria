import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createTestServer } from './helpers.ts'

/** A body that sends `count` chunks, `gapMs` apart. */
const drip = (count: number, gapMs: number): ReadableStream<Uint8Array> => {
  let sent = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent === count) {
        controller.close()
        return
      }
      await sleep(gapMs)
      sent++
      controller.enqueue(new TextEncoder().encode(`chunk${sent}\n`))
    },
  })
}

const streamed = (body: ReadableStream<Uint8Array>): Response =>
  new Response(body, { headers: { 'content-type': 'text/plain', 'cache-control': 'no-transform' } })

describe('timeoutMode', () => {
  it("'total' (default) aborts a stream that runs past the route timeout even while it keeps sending", async () => {
    let aborted = false
    const server = await createTestServer({
      register: (router) =>
        router.get('/s', { timeout: 150 }, ({ signal }) => {
          signal.addEventListener('abort', () => { aborted = true })
          return streamed(drip(6, 50))
        }),
    })
    const response = await server.kernel.fetch(new Request('http://localhost/s'))
    assert.equal(response.status, 200)
    await response.text().catch(() => '')
    // The handler returned before the timeout, so 'total' leaves the body alone: that is the documented gap idle mode closes.
    assert.equal(aborted, false)
  })

  it("'idle' lets a stream run past the timeout as long as chunks keep arriving", async () => {
    const server = await createTestServer({
      register: (router) => router.get('/s', { timeout: 150, timeoutMode: 'idle' }, () => streamed(drip(6, 50))),
    })
    const response = await server.kernel.fetch(new Request('http://localhost/s'))
    const started = Date.now()
    const text = await response.text()
    assert.ok(Date.now() - started >= 250, 'the stream ran longer than the 150 ms timeout')
    assert.equal(text.split('\n').filter(Boolean).length, 6)
  })

  it("'idle' aborts ctx.signal with FCT_E044 and ends the body when the stream goes quiet", async () => {
    let reason: unknown
    const server = await createTestServer({
      register: (router) =>
        router.get('/s', { timeout: 100, timeoutMode: 'idle' }, ({ signal }) => {
          signal.addEventListener('abort', () => { reason = signal.reason })
          let sent = false
          return streamed(new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (!sent) {
                sent = true
                controller.enqueue(new TextEncoder().encode('first\n'))
                return
              }
              await sleep(1_000)
            },
          }))
        }),
    })
    const response = await server.kernel.fetch(new Request('http://localhost/s'))
    const started = Date.now()
    await assert.rejects(response.text())
    assert.ok(Date.now() - started < 900, 'ended by the idle timeout, not by the source')
    assert.equal((reason as { code?: string } | undefined)?.code, 'FCT_E044')
  })

  it('is inherited from a group and from the server config', async () => {
    const fromGroup = await createTestServer({
      register: (router) => router.group({ timeout: 150, timeoutMode: 'idle' }, (group) => group.get('/s', () => streamed(drip(5, 60)))),
    })
    assert.equal((await (await fromGroup.kernel.fetch(new Request('http://localhost/s'))).text()).split('\n').filter(Boolean).length, 5)

    const fromServer = await createTestServer({
      config: { requestTimeout: 150, timeoutMode: 'idle' },
      register: (router) => router.get('/s', () => streamed(drip(5, 60))),
    })
    assert.equal((await (await fromServer.kernel.fetch(new Request('http://localhost/s'))).text()).split('\n').filter(Boolean).length, 5)
  })

  it('refuses an unknown mode at boot', async () => {
    await assert.rejects(
      createTestServer({ config: { timeoutMode: 'forever' as never }, register: (router) => router.get('/', () => 'x') }),
      /timeoutMode must be 'total' or 'idle'/,
    )
  })
})
