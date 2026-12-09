import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseSse } from '../src/sse.ts'

async function* chunks(parts: readonly string[]): AsyncGenerator<string> {
  for (const part of parts) yield part
}

async function collect(parts: readonly string[]): Promise<Array<{ event?: string; data: string }>> {
  const out: Array<{ event?: string; data: string }> = []
  for await (const event of parseSse(chunks(parts))) out.push(event)
  return out
}

describe('parseSse', () => {
  it('joins a line split across chunks', async () => {
    const events = await collect(['data: {"a"', ':1}\n\ndata: {"b":2}\n\n'])
    assert.deepEqual(events, [{ data: '{"a":1}' }, { data: '{"b":2}' }])
  })

  it('accepts CRLF and lone CR line endings, including a CRLF split between chunks', async () => {
    const events = await collect(['data: one\r', '\ndata: two\r\n\r\ndata: three\r\r'])
    assert.deepEqual(events, [{ data: 'one\ntwo' }, { data: 'three' }])
  })

  it('joins multi-line data with newlines and keeps event names', async () => {
    const events = await collect(['event: delta\ndata: first\ndata: second\n\n'])
    assert.deepEqual(events, [{ event: 'delta', data: 'first\nsecond' }])
  })

  it('ignores comment lines and blank-only blocks', async () => {
    const events = await collect([': keep-alive\n\n\n: ping\ndata: x\n\n'])
    assert.deepEqual(events, [{ data: 'x' }])
  })

  it('emits a final message that has no trailing blank line', async () => {
    const events = await collect(['data: tail'])
    assert.deepEqual(events, [{ data: 'tail' }])
  })

  it('decodes UTF-8 bytes split across chunks', async () => {
    const bytes = new TextEncoder().encode('data: héllo\n\n')
    async function* byteChunks(): AsyncGenerator<Uint8Array> {
      yield bytes.slice(0, 8)
      yield bytes.slice(8)
    }
    const out: string[] = []
    for await (const event of parseSse(byteChunks())) out.push(event.data)
    assert.deepEqual(out, ['héllo'])
  })
})
