import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { HttpContext } from '@factoria-js/core'
import { ssePoll } from '../src/index.ts'

/** A context with only the fields `sse()` and `ssePoll()` read: a request signal and headers. */
function context(signal: AbortSignal, headers: Record<string, string> = {}): HttpContext {
  return { headers: new Headers(headers), signal } as unknown as HttpContext
}

async function bodyOf(response: Response): Promise<string> {
  return response.text()
}

describe('ssePoll', () => {
  it('emits only when the key changes and stops after the done value', async () => {
    const values = [{ state: 'queued' }, { state: 'queued' }, { state: 'running' }, { state: 'done' }, { state: 'done' }]
    let index = 0
    const controller = new AbortController()
    const response = ssePoll(context(controller.signal), async () => values[Math.min(index++, values.length - 1)], {
      isDone: (value) => value.state === 'done',
      intervalMs: 50,
      event: (value) => `state-${value.state}`,
    })
    const text = await bodyOf(response)
    assert.equal(text, 'event: state-queued\ndata: {"state":"queued"}\n\nevent: state-running\ndata: {"state":"running"}\n\nevent: state-done\ndata: {"state":"done"}\n\n')
  })

  it('stops without emitting when read returns undefined', async () => {
    const controller = new AbortController()
    const response = ssePoll(context(controller.signal), async () => undefined, { isDone: () => false, intervalMs: 50 })
    assert.equal(await bodyOf(response), '')
  })

  it('ends the stream promptly when the request is aborted, and the process exits', async () => {
    const controller = new AbortController()
    const response = ssePoll(context(controller.signal), async () => ({ n: 1 }), { isDone: () => false, intervalMs: 50 })
    const reader = response.body!.getReader()
    const first = await reader.read()
    assert.match(new TextDecoder().decode(first.value), /data: \{"n":1\}/)
    controller.abort()
    const deadline = Date.now() + 1000
    let ended = false
    while (!ended) {
      if (Date.now() > deadline) assert.fail('the stream did not end after abort')
      ended = (await reader.read()).done
    }
  })

  it('refuses an intervalMs that is not a finite number of at least 50', () => {
    const controller = new AbortController()
    for (const intervalMs of [49, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => ssePoll(context(controller.signal), async () => undefined, { isDone: () => false, intervalMs }), (error: unknown) => (error as { code?: string }).code === 'FCT_E045')
    }
  })

  it('emits id lines and passes Last-Event-ID to read() so reconnecting clients resume', async () => {
    const controller = new AbortController()
    const seenIds: Array<string | undefined> = []
    const events = [
      { seq: 1, state: 'queued' },
      { seq: 2, state: 'running' },
      { seq: 3, state: 'done' },
    ]
    let cursor: number | undefined
    const response = ssePoll(
      context(controller.signal, { 'last-event-id': '1' }),
      async (lastEventId) => {
        seenIds.push(lastEventId)
        cursor ??= lastEventId === undefined ? 0 : events.findIndex((item) => String(item.seq) === lastEventId) + 1
        return events[cursor++]
      },
      {
        isDone: (value) => value.state === 'done',
        id: (value) => value.seq,
        intervalMs: 50,
      },
    )
    const text = await bodyOf(response)
    assert.deepEqual(seenIds, ['1', '1'])
    assert.equal(
      text,
      'event: message\nid: 2\ndata: {"seq":2,"state":"running"}\n\nevent: message\nid: 3\ndata: {"seq":3,"state":"done"}\n\n',
    )
  })
})
