import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { anthropic, createAi } from '../src/index.ts'

const KEY = 'sk-ant-test-SECRET-1234567890'

interface Recorded {
  url: string
  method: string
  headers: Record<string, string>
  body: unknown
}

/** A fetch double that records each call and answers with the scripted responses in order. */
function fakeFetch(responses: Array<() => Response>): { fetch: typeof globalThis.fetch; calls: Recorded[] } {
  const calls: Recorded[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string>) },
      body: JSON.parse(String(init?.body)),
    })
    const next = responses.shift()
    if (next === undefined) throw new Error('unexpected extra request')
    return next()
  }) as typeof globalThis.fetch
  return { fetch, calls }
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): () => Response {
  return () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

/** A streamed reply. Each part is one network chunk, so an event can be split across parts. */
function sse(parts: readonly string[]): () => Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  })
  return () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function clientFor(responses: Array<() => Response>, extra: { retries?: number } = {}) {
  const recorder = fakeFetch(responses)
  const ai = createAi({
    default: 'anthropic',
    providers: { anthropic: anthropic({ apiKey: KEY }) },
    fetch: recorder.fetch,
    ...extra,
  })
  return { ai, calls: recorder.calls }
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => assert.fail('expected a rejection'),
    (caught: unknown) => caught,
  )
}

/** Reads a stream to its end, so a rejection inside it surfaces. */
async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  const events: unknown[] = []
  for await (const event of stream) events.push(event)
}

/** The JSON body of the request at `index`; fails the test when that request was not made. */
function bodyOf(calls: readonly Recorded[], index: number): Record<string, unknown> {
  const call = calls[index]
  assert.ok(call !== undefined, `no request at index ${index}`)
  return call.body as Record<string, unknown>
}

describe('anthropic text', () => {
  it('sends the exact URL, headers and body, and maps a plain reply', async () => {
    const { ai, calls } = clientFor([
      json({
        content: [{ type: 'text', text: 'Hi ' }, { type: 'text', text: 'there' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 7, output_tokens: 2 },
      }),
    ])
    const result = await ai.text({
      model: 'claude-sonnet-4-5',
      system: 'Be brief',
      prompt: 'Say hi',
      temperature: 0.2,
      maxTokens: 50,
    })

    assert.equal(calls[0]?.url, 'https://api.anthropic.com/v1/messages')
    assert.equal(calls[0]?.method, 'POST')
    assert.equal(calls[0]?.headers['x-api-key'], KEY)
    assert.equal(calls[0]?.headers['anthropic-version'], '2023-06-01')
    assert.equal(calls[0]?.headers['content-type'], 'application/json')
    assert.equal(calls[0]?.headers.authorization, undefined)
    assert.deepEqual(calls[0]?.body, {
      model: 'claude-sonnet-4-5',
      max_tokens: 50,
      system: 'Be brief',
      messages: [{ role: 'user', content: 'Say hi' }],
      temperature: 0.2,
    })
    assert.equal(result.text, 'Hi there')
    assert.deepEqual(result.toolCalls, [])
    assert.deepEqual(result.usage, { inputTokens: 7, outputTokens: 2 })
    assert.equal(result.finishReason, 'stop')
  })

  it('always sends max_tokens, defaulting to 1024, and moves system messages to the top level', async () => {
    const { ai, calls } = clientFor([json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'max_tokens' })])
    const result = await ai.text({
      model: 'claude-sonnet-4-5',
      messages: [
        { role: 'system', content: 'Rule one' },
        { role: 'user', content: 'Q' },
        { role: 'assistant', content: 'A' },
      ],
    })

    assert.deepEqual(calls[0]?.body, {
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      system: 'Rule one',
      messages: [
        { role: 'user', content: 'Q' },
        { role: 'assistant', content: 'A' },
      ],
    })
    assert.equal(result.finishReason, 'length')
  })

  it('sends tools and tool choice, and maps tool_use blocks to tool calls', async () => {
    const { ai, calls } = clientFor([
      json({
        content: [
          { type: 'text', text: 'Checking.' },
          { type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Jakarta' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 3, output_tokens: 4 },
      }),
    ])
    const result = await ai.text({
      model: 'claude-sonnet-4-5',
      prompt: 'Weather?',
      tools: [{ name: 'weather', description: 'Get weather', parameters: { type: 'object' } }],
      toolChoice: { name: 'weather' },
    })

    assert.deepEqual(calls[0]?.body, {
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'Weather?' }],
      tools: [{ name: 'weather', description: 'Get weather', input_schema: { type: 'object' } }],
      tool_choice: { type: 'tool', name: 'weather' },
    })
    assert.equal(result.text, 'Checking.')
    assert.deepEqual(result.toolCalls, [{ id: 'toolu_1', name: 'weather', arguments: { city: 'Jakarta' } }])
    assert.equal(result.finishReason, 'tool-calls')
  })

  it('maps toolChoice auto and required to auto and any', async () => {
    const { ai, calls } = clientFor([json({ content: [], stop_reason: 'end_turn' }), json({ content: [], stop_reason: 'end_turn' })])
    const tools = [{ name: 'weather', description: 'Get weather', parameters: { type: 'object' } }]
    await ai.text({ model: 'm', prompt: 'x', tools, toolChoice: 'auto' })
    await ai.text({ model: 'm', prompt: 'x', tools, toolChoice: 'required' })

    assert.deepEqual(bodyOf(calls, 0).tool_choice, { type: 'auto' })
    assert.deepEqual(bodyOf(calls, 1).tool_choice, { type: 'any' })
  })

  it('omits tools when the tool choice is none', async () => {
    const { ai, calls } = clientFor([json({ content: [{ type: 'text', text: 'no tools' }], stop_reason: 'end_turn' })])
    await ai.text({
      model: 'm',
      prompt: 'x',
      tools: [{ name: 'weather', description: 'Get weather', parameters: { type: 'object' } }],
      toolChoice: 'none',
    })
    assert.deepEqual(calls[0]?.body, { model: 'm', max_tokens: 1024, messages: [{ role: 'user', content: 'x' }] })
  })

  it('returns tool results and prior tool calls as tool_result and tool_use blocks', async () => {
    const { ai, calls } = clientFor([json({ content: [{ type: 'text', text: 'Sunny' }], stop_reason: 'end_turn' })])
    await ai.text({
      model: 'm',
      messages: [
        { role: 'user', content: 'Weather?' },
        {
          role: 'assistant',
          content: 'Checking.',
          toolCalls: [{ id: 'toolu_1', name: 'weather', arguments: { city: 'Jakarta' } }],
        },
        { role: 'tool', content: '31C', toolCallId: 'toolu_1' },
      ],
    })

    assert.deepEqual(calls[0]?.body, {
      model: 'm',
      max_tokens: 1024,
      messages: [
        { role: 'user', content: 'Weather?' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking.' },
            { type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Jakarta' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '31C' }] },
      ],
    })
  })

  it('sends a custom base URL and version', async () => {
    const recorder = fakeFetch([json({ content: [], stop_reason: 'end_turn' })])
    const ai = createAi({
      default: 'anthropic',
      providers: { anthropic: anthropic({ apiKey: KEY, baseUrl: 'https://proxy.example/', version: '2024-01-01' }) },
      fetch: recorder.fetch,
    })
    await ai.text({ model: 'm', prompt: 'x' })
    assert.equal(recorder.calls[0]?.url, 'https://proxy.example/v1/messages')
    assert.equal(recorder.calls[0]?.headers['anthropic-version'], '2024-01-01')
  })
})

describe('anthropic stream', () => {
  it('streams text and a tool call, split mid-event across chunks', async () => {
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel',
      'lo"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_9","name":"weather","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"Jakarta\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":21}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]
    // Split the stream at an arbitrary point inside the first text delta's event.
    const cut = events[2]!.length - 4
    const joined = events.join('')
    const splitAt = joined.indexOf(events[2]!) + cut
    const { ai, calls } = clientFor([sse([joined.slice(0, splitAt), joined.slice(splitAt)])])

    const received: unknown[] = []
    for await (const event of ai.stream({ model: 'm', prompt: 'x' })) received.push(event)

    assert.equal(calls[0]?.url, 'https://api.anthropic.com/v1/messages')
    assert.equal(bodyOf(calls, 0).stream, true)
    assert.deepEqual(received, [
      { type: 'text', delta: 'Hello' },
      { type: 'tool-call', id: 'toolu_9', name: 'weather', arguments: { city: 'Jakarta' } },
      { type: 'done', usage: { inputTokens: 12, outputTokens: 21 }, finishReason: 'tool-calls' },
    ])
  })

  it('throws FCT_E158 on an error event, carrying the type but not the message', async () => {
    const { ai } = clientFor([
      sse([
        `event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"leaked ${KEY}"}}\n\n`,
      ]),
    ])
    const error = await rejection(drain(ai.stream({ model: 'm', prompt: 'x' })))
    assert.ok(error instanceof FactoriaError)
    assert.equal(error.code, 'FCT_E158')
    assert.deepEqual(error.meta, { provider: 'anthropic', type: 'overloaded_error' })
    assert.equal(error.message.includes(KEY), false)
  })
})

describe('anthropic embed and errors', () => {
  it('refuses embeddings with FCT_E158 and never calls fetch', async () => {
    const recorder = fakeFetch([])
    const ai = createAi({ default: 'anthropic', providers: { anthropic: anthropic({ apiKey: KEY }) }, fetch: recorder.fetch })
    const error = await rejection(ai.embed({ model: 'm', input: 'x' }))
    assert.ok(error instanceof FactoriaError)
    assert.equal(error.code, 'FCT_E158')
    assert.equal(error.message, 'Anthropic does not offer embeddings')
    assert.equal(recorder.calls.length, 0)
  })

  it('throws FCT_E158 with provider, status and type meta, and no key anywhere', async () => {
    const { ai } = clientFor([json({ error: { type: 'authentication_error', message: `bad key ${KEY}` } }, 401)])
    const error = await rejection(ai.text({ model: 'm', prompt: 'x' }))
    assert.ok(error instanceof FactoriaError)
    assert.equal(error.code, 'FCT_E158')
    assert.deepEqual(error.meta, { provider: 'anthropic', status: 401, type: 'authentication_error' })
    assert.equal(error.message.includes(KEY), false)
    assert.equal(JSON.stringify(error.meta).includes(KEY), false)
  })

  it('redacts the key from a network failure message', async () => {
    const failing = (async () => {
      throw new Error(`socket closed while using ${KEY}`)
    }) as typeof globalThis.fetch
    const ai = createAi({ default: 'anthropic', providers: { anthropic: anthropic({ apiKey: KEY }) }, fetch: failing, retries: 0 })
    const error = await rejection(ai.text({ model: 'm', prompt: 'x' }))
    assert.ok(error instanceof FactoriaError)
    assert.equal(error.message.includes(KEY), false)
    assert.match(error.message, /\[redacted\]/)
  })

  it('retries a 529 after the Retry-After delay, then succeeds', async () => {
    const { ai, calls } = clientFor([
      json({ error: { type: 'overloaded_error', message: 'busy' } }, 529, { 'retry-after': '0' }),
      json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
    ])
    const result = await ai.text({ model: 'm', prompt: 'x' })
    assert.equal(result.text, 'ok')
    assert.equal(calls.length, 2)
  })
})
