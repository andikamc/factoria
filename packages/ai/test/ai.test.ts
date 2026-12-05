import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { createAi, fakeAi } from '../src/index.ts'
import type { AiTextResult } from '../src/index.ts'

interface Recorded {
  readonly url: string
  readonly headers: Record<string, string | string[] | undefined>
  readonly body: Record<string, unknown>
}

/** A one-shot HTTP server that answers with `reply` and records the request it received. */
async function withServer(reply: { status: number; body: unknown }, run: (baseUrl: string, seen: Recorded[]) => Promise<void>): Promise<void> {
  const seen: Recorded[] = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk: Buffer) => {
      raw += chunk.toString()
    })
    request.on('end', () => {
      seen.push({ url: request.url ?? '', headers: request.headers, body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>) })
      response.statusCode = reply.status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(reply.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    await run(baseUrl, seen)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test('OpenAI text maps tools, reads a tool call and normalises usage', async () => {
  await withServer(
    {
      status: 200,
      body: {
        model: 'gpt-4o-mini',
        choices: [{ message: { content: 'calling', tool_calls: [{ id: 'call_1', function: { name: 'get_weather', arguments: '{"city":"Jakarta"}' } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      },
    },
    async (baseUrl, seen) => {
      const client = createAi({ provider: 'openai', apiKey: 'sk-test', baseUrl })
      const result = await client.text({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'weather?' }], tools: [{ name: 'get_weather', parameters: { type: 'object' } }] })
      const sent = seen[0]!
      assert.equal(sent.url, '/chat/completions')
      assert.equal(sent.headers.authorization, 'Bearer sk-test')
      assert.deepEqual(sent.body.tool_choice, 'auto')
      assert.deepEqual((sent.body.tools as unknown[])[0], { type: 'function', function: { name: 'get_weather', description: '', parameters: { type: 'object' } } })
      assert.equal(result.text, 'calling')
      assert.deepEqual(result.toolCalls[0], { id: 'call_1', name: 'get_weather', arguments: { city: 'Jakarta' } })
      assert.equal(result.finishReason, 'tool_calls')
      assert.deepEqual(result.usage, { inputTokens: 11, outputTokens: 7 })
    },
  )
})

test('Anthropic lifts the system prompt out of messages and reads a tool_use block', async () => {
  await withServer(
    { status: 200, body: { model: 'claude-sonnet-4', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 4 } } },
    async (baseUrl, seen) => {
      const client = createAi({ provider: 'anthropic', apiKey: 'ant-key', baseUrl })
      const result = await client.text({ model: 'claude-sonnet-4', messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }] })
      const sent = seen[0]!
      assert.equal(sent.headers['x-api-key'], 'ant-key')
      assert.equal(sent.headers['anthropic-version'], '2023-06-01')
      assert.equal(sent.body.system, 'be brief')
      assert.deepEqual(sent.body.messages, [{ role: 'user', content: 'hi' }])
      assert.equal(sent.body.max_tokens, 1024)
      assert.equal(result.text, 'ok')
      assert.deepEqual(result.toolCalls[0]!.arguments, { q: 'x' })
      assert.equal(result.finishReason, 'stop')
    },
  )
})

test('Gemini reads parts and a functionCall', async () => {
  await withServer(
    { status: 200, body: { candidates: [{ content: { parts: [{ text: 'hello ' }, { functionCall: { name: 'ping', args: { host: 'x' } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 6 } } },
    async (baseUrl, seen) => {
      const client = createAi({ provider: 'gemini', apiKey: 'g-key', baseUrl })
      const result = await client.text({ model: 'gemini-2.0-flash', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'go' }] })
      const sent = seen[0]!
      assert.equal(sent.headers['x-goog-api-key'], 'g-key')
      assert.equal(sent.url, '/models/gemini-2.0-flash:generateContent')
      assert.equal((sent.body.systemInstruction as { parts: { text: string }[] }).parts[0]!.text, 'sys')
      assert.deepEqual(sent.body.contents, [{ role: 'user', parts: [{ text: 'go' }] }])
      assert.equal(result.text, 'hello ')
      assert.equal(result.toolCalls[0]!.name, 'ping')
      assert.equal(result.finishReason, 'tool_calls')
      assert.deepEqual(result.usage, { inputTokens: 5, outputTokens: 6 })
    },
  )
})

test('OpenAI embeddings parse the vectors and usage', async () => {
  await withServer({ status: 200, body: { data: [{ embedding: [0.1, 0.2] }, { embedding: [0.3] }], usage: { prompt_tokens: 9 } } }, async (baseUrl, seen) => {
    const client = createAi({ provider: 'openai', apiKey: 'k', baseUrl })
    const result = await client.embeddings({ model: 'text-embedding-3-small', input: ['a', 'b'] })
    assert.equal(seen[0]!.url, '/embeddings')
    assert.deepEqual(result.embeddings, [[0.1, 0.2], [0.3]])
    assert.equal(result.usage.inputTokens, 9)
  })
})

test('Gemini embeddings use batchEmbedContents', async () => {
  await withServer({ status: 200, body: { embeddings: [{ values: [1, 2] }] } }, async (baseUrl, seen) => {
    const client = createAi({ provider: 'gemini', apiKey: 'k', baseUrl })
    const result = await client.embeddings({ model: 'text-embedding-004', input: ['x'] })
    assert.equal(seen[0]!.url, '/models/text-embedding-004:batchEmbedContents')
    assert.deepEqual(result.embeddings, [[1, 2]])
  })
})

test('Anthropic embeddings are refused as a caller error', async () => {
  const client = createAi({ provider: 'anthropic', apiKey: 'k' })
  await assert.rejects(client.embeddings({ model: 'x', input: ['y'] }), (error: unknown) => (error as FactoriaError).code === 'FCT_E045')
})

test('a non-2xx becomes a FactoriaError that carries no upstream body and no key', async () => {
  await withServer({ status: 500, body: { secret: 'sk-should-never-appear', prompt: 'customer text' } }, async (baseUrl) => {
    const client = createAi({ provider: 'openai', apiKey: 'sk-the-key', baseUrl })
    const failure = await client.text({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }).catch((error: unknown) => error)
    assert.ok(failure instanceof FactoriaError)
    assert.equal(failure.code, 'FCT_E107')
    const rendered = `${failure.message} ${JSON.stringify(failure.meta)}`
    assert.ok(!rendered.includes('sk-should-never-appear'), 'the upstream body is dropped')
    assert.ok(!rendered.includes('customer text'), 'the prompt is dropped')
    assert.ok(!rendered.includes('sk-the-key'), 'the api key is dropped')
  })
})

test('an unknown provider is a caller error', () => {
  assert.throws(() => createAi({ provider: 'nope' as never, apiKey: 'k' }), (error: unknown) => (error as FactoriaError).code === 'FCT_E045')
})

test('fakeAi answers in order, records each request and refuses to run out silently', async () => {
  const answer: AiTextResult = { text: 'one', toolCalls: [], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 }, model: 'm' }
  const fake = fakeAi([answer, answer])
  assert.equal(fake.remaining, 2)
  assert.equal((await fake.text({ model: 'm', messages: [] })).text, 'one')
  await fake.embeddings({ model: 'm', input: ['x'] }).catch((error: unknown) => assert.ok(error instanceof FactoriaError))
  assert.equal(fake.requests.length, 2)
  assert.equal(fake.remaining, 0)
  await assert.rejects(fake.text({ model: 'm', messages: [] }), /no answer/)
})

test('a text call given an embedding answer is refused rather than silently returning the wrong shape', async () => {
  const fake = fakeAi([{ embeddings: [[1]], usage: { inputTokens: 0, outputTokens: 0 }, model: 'm' }])
  await assert.rejects(fake.text({ model: 'm', messages: [] }), /embedding answer/)
})
