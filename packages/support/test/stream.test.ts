import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { describe, it } from 'node:test'
import { assertContentLength, limitBytes, readBytes, readText } from '../src/stream.ts'

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<number> {
  let total = 0
  for await (const chunk of stream) total += chunk.byteLength
  return total
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await promise
  } catch (error) {
    return error as Error & { code?: string }
  }
  assert.fail('expected a rejection')
}

describe('stream: limitBytes', () => {
  const cases: [string, number, number, boolean][] = [
    ['under the cap passes', 4, 3, true],
    ['exactly the cap passes', 4, 4, true],
    ['one byte over the cap fails', 4, 5, false],
  ]
  for (const [name, cap, size, passes] of cases) {
    it(name, async () => {
      const source = streamOf(new Uint8Array(size))
      const limited = limitBytes(source, cap)
      if (passes) assert.equal(await drain(limited), size)
      else {
        const error = await rejectionOf(drain(limited))
        assert.equal(error.code, 'ELIMIT')
      }
    })
  }

  it('the default error carries code ELIMIT and the limit', async () => {
    const error = await rejectionOf(drain(limitBytes(streamOf(new Uint8Array(10)), 4)))
    assert.equal(error.code, 'ELIMIT')
    assert.equal((error as Error & { limit?: number }).limit, 4)
  })

  it('options.error replaces the default error', async () => {
    const custom = new Error('custom')
    const error = await rejectionOf(drain(limitBytes(streamOf(new Uint8Array(10)), 4, { error: () => custom })))
    assert.equal(error, custom)
  })

  it('counts many small chunks across the cap', async () => {
    const chunks = Array.from({ length: 10 }, () => new Uint8Array(1))
    assert.equal(await drain(limitBytes(streamOf(...chunks), 10)), 10)
    const error = await rejectionOf(drain(limitBytes(streamOf(...chunks), 9)))
    assert.equal(error.code, 'ELIMIT')
  })

  it('a single huge chunk over the cap fails', async () => {
    const error = await rejectionOf(drain(limitBytes(streamOf(new Uint8Array(1024 * 1024)), 1024)))
    assert.equal(error.code, 'ELIMIT')
  })

  it('cancelling the output cancels the source', async () => {
    let cancelledWith: unknown
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1))
      },
      cancel(reason) {
        cancelledWith = reason
      },
    })
    const limited = limitBytes(source, 100)
    const reader = limited.getReader()
    await reader.read()
    await reader.cancel('stop')
    assert.equal(cancelledWith, 'stop')
  })

  it('exceeding the cap cancels the source', async () => {
    let cancelled = false
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(3))
      },
      cancel() {
        cancelled = true
      },
    })
    await rejectionOf(drain(limitBytes(source, 5)))
    assert.equal(cancelled, true)
  })

  it('pulls the source only as the consumer reads (no extra buffering)', async () => {
    let pulls = 0
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1
          controller.enqueue(new Uint8Array(1))
          if (pulls === 20) controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const reader = limitBytes(source, 1000).getReader()
    await reader.read()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(pulls, 1)
    await reader.read()
    assert.equal(pulls, 2)
    await reader.cancel()
  })

  it('rejects a non-positive or non-integer maxBytes with RangeError', () => {
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2, Number.NaN]) {
      assert.throws(() => limitBytes(streamOf(), bad), RangeError)
    }
  })
})

async function* asyncChunks(): AsyncGenerator<Uint8Array> {
  yield new Uint8Array([9])
  yield new Uint8Array([8, 7])
}

describe('stream: readBytes', () => {
  it('collects a web stream', async () => {
    const bytes = await readBytes(streamOf(new Uint8Array([1, 2]), new Uint8Array([3])))
    assert.deepEqual([...bytes], [1, 2, 3])
  })

  it('collects an async iterable', async () => {
    assert.deepEqual([...(await readBytes(asyncChunks()))], [9, 8, 7])
  })

  it('collects a Node Readable', async () => {
    const bytes = await readBytes(Readable.from([new Uint8Array([4]), new Uint8Array([5])]))
    assert.deepEqual([...bytes], [4, 5])
  })

  it('refuses as soon as the total exceeds maxBytes and cancels the source', async () => {
    let cancelled = false
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(4))
      },
      cancel() {
        cancelled = true
      },
    })
    const error = await rejectionOf(readBytes(source, { maxBytes: 7 }))
    assert.equal(error.code, 'ELIMIT')
    assert.equal(cancelled, true)
  })

  it('accepts exactly maxBytes', async () => {
    assert.equal((await readBytes(streamOf(new Uint8Array(4)), { maxBytes: 4 })).byteLength, 4)
  })

  it('rejects with signal.reason and cancels the source when aborted mid-read', async () => {
    const controller = new AbortController()
    let cancelled = false
    const source = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {})
      },
      cancel() {
        cancelled = true
      },
    })
    const pending = readBytes(source, { signal: controller.signal })
    const reason = new Error('user left')
    controller.abort(reason)
    assert.equal(await rejectionOf(pending), reason)
    assert.equal(cancelled, true)
  })

  it('rejects at once when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('early'))
    await assert.rejects(readBytes(streamOf(new Uint8Array(1)), { signal: controller.signal }), /early/)
  })

  it('a non-positive maxBytes is a RangeError', async () => {
    await assert.rejects(readBytes(streamOf(), { maxBytes: 0 }), RangeError)
  })
})

describe('stream: readText', () => {
  it('decodes UTF-8', async () => {
    assert.equal(await readText(streamOf(new TextEncoder().encode('héllo'))), 'héllo')
  })

  it('invalid UTF-8 is refused with EUTF8 (fatal decoding, as http does)', async () => {
    const error = await rejectionOf(readText(streamOf(new Uint8Array([0xff, 0xfe]))))
    assert.equal(error.code, 'EUTF8')
  })

  it('applies the same cap', async () => {
    const error = await rejectionOf(readText(streamOf(new Uint8Array(5)), { maxBytes: 4 }))
    assert.equal(error.code, 'ELIMIT')
  })
})

const headersWith = (value: string | null): Headers => {
  const headers = new Headers()
  if (value !== null) headers.set('content-length', value)
  return headers
}

describe('stream: assertContentLength', () => {
  it('no header passes', () => {
    assert.doesNotThrow(() => assertContentLength(new Headers(), 10))
  })

  it('a value within the cap passes, and exactly the cap passes', () => {
    assert.doesNotThrow(() => assertContentLength(headersWith('10'), 10))
    assert.doesNotThrow(() => assertContentLength(headersWith('0'), 10))
  })

  it('a value over the cap throws ELIMIT', () => {
    assert.throws(() => assertContentLength(headersWith('11'), 10), (error: Error & { code?: string }) => error.code === 'ELIMIT')
  })

  it('options.error replaces the over-cap error', () => {
    const custom = new Error('too big')
    assert.throws(() => assertContentLength(headersWith('11'), 10, { error: () => custom }), (error) => error === custom)
  })

  it('malformed values throw EHEADER (as http checkContentLength does)', () => {
    for (const bad of ['abc', '-1', '1.5', '5, 5', '5, 6']) {
      assert.throws(() => assertContentLength(headersWith(bad), 10), (error: Error & { code?: string }) => error.code === 'EHEADER', bad)
    }
  })

  it('exponent and hex forms are numbers to http (Number("1e3") is 1000), so they hit the cap, not EHEADER', () => {
    assert.throws(() => assertContentLength(headersWith('1e3'), 10), (error: Error & { code?: string }) => error.code === 'ELIMIT')
    assert.throws(() => assertContentLength(headersWith('0x10'), 10), (error: Error & { code?: string }) => error.code === 'ELIMIT')
    assert.doesNotThrow(() => assertContentLength(headersWith('0x5'), 10))
  })

  it('an empty value is read as 0, as http does with Number("")', () => {
    assert.doesNotThrow(() => assertContentLength(headersWith(''), 10))
  })

  it('rejects an invalid maxBytes with RangeError', () => {
    assert.throws(() => assertContentLength(new Headers(), 0), RangeError)
  })
})
