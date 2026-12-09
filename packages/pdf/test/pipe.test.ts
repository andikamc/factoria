import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { PassThrough } from 'node:stream'
import { DevToolsPipe } from '../src/pipe.ts'

function harness() {
  const toChrome = new PassThrough()
  const fromChrome = new PassThrough()
  const sent: string[] = []
  toChrome.on('data', (chunk: Buffer) => sent.push(chunk.toString('utf8')))
  const pipe = new DevToolsPipe(toChrome, fromChrome)
  return { pipe, sent, reply: (text: string) => fromChrome.write(text) }
}

describe('DevToolsPipe', () => {
  it('writes each command as JSON followed by a NUL byte', async () => {
    const { pipe, sent, reply } = harness()
    const pending = pipe.send('Browser.getVersion')
    reply('{"id":1,"result":{"product":"Chrome"}}\0')
    assert.deepEqual(await pending, { product: 'Chrome' })
    assert.equal(sent.join(''), '{"id":1,"method":"Browser.getVersion","params":{}}\0')
  })

  it('splits messages that arrive in pieces or together on NUL', async () => {
    const { pipe, reply } = harness()
    const first = pipe.send('A.one')
    const second = pipe.send('A.two')
    reply('{"id":1,"result":{"n":1}}\0{"id":2,"res')
    reply('ult":{"n":2}}\0')
    assert.deepEqual(await first, { n: 1 })
    assert.deepEqual(await second, { n: 2 })
  })

  it('rejects a request that the browser answers with an error', async () => {
    const { pipe, reply } = harness()
    const pending = pipe.send('Page.bogus')
    reply('{"id":1,"error":{"message":"not found"}}\0')
    await assert.rejects(pending, /Page\.bogus failed: not found/)
  })

  it('delivers events with their session id to subscribers', () => {
    const { pipe, reply } = harness()
    const seen: string[] = []
    pipe.onEvent(event => seen.push(`${event.sessionId}:${event.method}`))
    reply('{"method":"Page.lifecycleEvent","sessionId":"s1","params":{}}\0')
    assert.deepEqual(seen, ['s1:Page.lifecycleEvent'])
  })

  it('rejects pending requests when the pipe closes', async () => {
    const { pipe } = harness()
    const pending = pipe.send('Page.printToPDF')
    pipe.close()
    await assert.rejects(pending, /closed/)
  })
})
