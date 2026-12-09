import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { createAi, openai } from '../src/index.ts'

const KEY = 'sk-test-SECRET-1234567890'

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
    default: 'openai',
    providers: { openai: openai({ apiKey: KEY }) },
    fetch: recorder.fetch,
    ...extra,
  })
  return { ai, calls: recorder.calls }
}

describe('openai text', () => {
  it('sends the exact URL, headers and body, and maps a plain reply', async () => {
    const { ai, calls } = clientFor([
      json({
        choices: [{ message: { role: 'assistant', content: 'Hi there' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 7, completion_tokens: 2 },
      }),
    ])
    const result = await ai.text({
      model: 'gpt-4o-mini',
      system: 'Be brief',
      prompt: 'Say hi',
      temperature: 0.2,
      maxTokens: 50,
    })

    assert.equal(calls[0]?.url, 'https://api.openai.com/v1/chat/completions')
    assert.equal(calls[0]?.method, 'POST')
    assert.equal(calls[0]?.headers.authorization, `Bearer ${KEY}`)
    assert.equal(calls[0]?.headers['content-type'], 'application/json')
    assert.deepEqual(calls[0]?.body, {
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'Be brief' },
        { role: 'user', content: 'Say hi' },
      ],
      temperature: 0.2,
      max_completion_tokens: 50,
    })
    assert.equal(result.text, 'Hi there')
    assert.deepEqual(result.toolCalls, [])
    assert.deepEqual(result.usage, { inputTokens: 7, outputTokens: 2 })
    assert.equal(result.finishReason, 'stop')
  })

  it('sends tools and tool choice, and maps tool calls with parsed arguments', async () => {
    const { ai, calls } = clientFor([
      json({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Jakarta"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 4 },
      }),
    ])
    const result = await ai.text({
      model: 'gpt-4o-mini',
      prompt: 'Weather?',
      tools: [{ name: 'weather', description: 'Get weather', parameters: { type: 'object' } }],
      toolChoice: { name: 'weather' },
    })

    assert.deepEqual(calls[0]?.body, {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Weather?' }],
      tools: [{ type: 'function', function: { name: 'weather', description: 'Get weather', parameters: { type: 'object' } } }],
      tool_choice: { type: 'function', function: { name: 'weather' } },
    })
    assert.deepEqual(result.toolCalls, [{ id: 'call_1', name: 'weather', arguments: { city: 'Jakarta' } }])
    assert.equal(result.finishReason, 'tool-calls')
    assert.equal(result.text, '')
  })

  it('sends a tool result back as a tool message with its call id', async () => {
    const { ai, calls } = clientFor([json({ choices: [{ message: { content: 'Sunny' }, finish_reason: 'stop' }] })])
    await ai.text({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'user', content: 'Weather?' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'weather', arguments: { city: 'Jakarta' } }] },
        { role: 'tool', content: '{"sky":"sunny"}', toolCallId: 'call_1' },
      ],
    })
    assert.deepEqual(calls[0]?.body, {
      model: 'gpt-4o-mini',
      messages: [
        { role: 'user', content: 'Weather?' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Jakarta"}' } }],
        },
        { role: 'tool', content: '{"sky":"sunny"}', tool_call_id: 'call_1' },
      ],
    })
  })

  it('sends a JSON schema response format', async () => {
    const { ai, calls } = clientFor([json({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] })])
    await ai.text({ model: 'gpt-4o-mini', prompt: 'x', responseFormat: { type: 'json', schema: { type: 'object' } } })
    const body = calls[0]?.body as { response_format: unknown }
    assert.deepEqual(body.response_format, {
      type: 'json_schema',
      json_schema: { name: 'response', schema: { type: 'object' } },
    })
  })

  it('uses a custom base URL and organization header', async () => {
    const recorder = fakeFetch([json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })])
    const ai = createAi({
      default: 'openai',
      providers: { openai: openai({ apiKey: KEY, baseUrl: 'https://proxy.example/v1/', organization: 'org_1' }) },
      fetch: recorder.fetch,
    })
    await ai.text({ model: 'm', prompt: 'x' })
    assert.equal(recorder.calls[0]?.url, 'https://proxy.example/v1/chat/completions')
    assert.equal(recorder.calls[0]?.headers['OpenAI-Organization'], 'org_1')
  })
})

describe('openai stream', () => {
  it('streams text and accumulates indexed tool-call arguments split across chunks', async () => {
    const { ai, calls } = clientFor([
      sse([
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\r\n\r\n',
        'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","function":{"name":"wea"}}]}}]}\n',
        '\ndata: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"ther","arguments":"{\\"city\\""}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\\"Jakarta\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":6}}\n\n',
        'data: [DONE]\n\n',
      ]),
    ])

    const events = []
    for await (const event of ai.stream({
      model: 'gpt-4o-mini',
      prompt: 'Hi',
      tools: [{ name: 'weather', description: 'Get weather', parameters: { type: 'object' } }],
    })) {
      events.push(event)
    }

    const body = calls[0]?.body as { stream: boolean; stream_options: unknown }
    assert.equal(body.stream, true)
    assert.deepEqual(body.stream_options, { include_usage: true })
    assert.deepEqual(events, [
      { type: 'text', delta: 'Hel' },
      { type: 'text', delta: 'lo' },
      { type: 'tool-call', id: 'call_9', name: 'weather', arguments: { city: 'Jakarta' } },
      { type: 'done', usage: { inputTokens: 5, outputTokens: 6 }, finishReason: 'tool-calls' },
    ])
  })
})

describe('openai embeddings', () => {
  it('sends the exact body and returns vectors in input order', async () => {
    const { ai, calls } = clientFor([
      json({
        data: [
          { index: 1, embedding: [0.3, 0.4] },
          { index: 0, embedding: [0.1, 0.2] },
        ],
        usage: { prompt_tokens: 4 },
      }),
    ])
    const result = await ai.embed({ model: 'text-embedding-3-small', input: ['a', 'b'] })

    assert.equal(calls[0]?.url, 'https://api.openai.com/v1/embeddings')
    assert.deepEqual(calls[0]?.body, { model: 'text-embedding-3-small', input: ['a', 'b'] })
    assert.deepEqual(result.embeddings, [
      [0.1, 0.2],
      [0.3, 0.4],
    ])
    assert.deepEqual(result.usage, { inputTokens: 4, outputTokens: 0 })
  })
})

describe('retries, errors and secrecy', () => {
  it('retries a 429 after the Retry-After delay, then succeeds', async () => {
    const { ai, calls } = clientFor([
      json({ error: { type: 'rate_limit_error', message: 'slow down' } }, 429, { 'retry-after': '0' }),
      json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    ])
    const result = await ai.text({ model: 'm', prompt: 'x' })
    assert.equal(result.text, 'ok')
    assert.equal(calls.length, 2)
  })

  it('throws FCT_E158 with provider, status and type meta, and no key anywhere', async () => {
    const { ai } = clientFor([json({ error: { type: 'invalid_request_error', message: `bad key ${KEY}` } }, 400)])
    const error = await ai.text({ model: 'm', prompt: 'x' }).then(
      () => assert.fail('expected a rejection'),
      (caught: unknown) => caught,
    )
    assert.ok(error instanceof FactoriaError)
    assert.equal(error.code, 'FCT_E158')
    assert.deepEqual(error.meta, { provider: 'openai', status: 400, type: 'invalid_request_error' })
    assert.equal(error.message.includes(KEY), false)
    assert.equal(JSON.stringify(error.meta).includes(KEY), false)
  })

  it('redacts the key from a network failure message', async () => {
    const failing = (async () => {
      throw new Error(`socket closed while using ${KEY}`)
    }) as typeof globalThis.fetch
    const ai = createAi({ default: 'openai', providers: { openai: openai({ apiKey: KEY }) }, fetch: failing, retries: 0 })
    const error = await ai.text({ model: 'm', prompt: 'x' }).then(
      () => assert.fail('expected a rejection'),
      (caught: unknown) => caught,
    )
    assert.ok(error instanceof FactoriaError)
    assert.equal(error.message.includes(KEY), false)
    assert.match(error.message, /\[redacted\]/)
  })

  it('reports an unknown provider name as FCT_E158 without a key', async () => {
    const ai = createAi({ default: 'openai', providers: { openai: openai({ apiKey: KEY }) }, fetch: fakeFetch([]).fetch })
    await assert.rejects(ai.text({ provider: 'nope', model: 'm', prompt: 'x' }), (error: unknown) => {
      assert.ok(error instanceof FactoriaError)
      assert.equal(error.code, 'FCT_E158')
      return true
    })
  })
})
