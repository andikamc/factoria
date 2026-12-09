import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { createAi, gemini } from '../src/index.ts'

const KEY = 'AIza-test-SECRET-1234567890'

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
    default: 'gemini',
    providers: { gemini: gemini({ apiKey: KEY }) },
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

/** The JSON body of the request at `index`; fails the test when that request was not made. */
function bodyOf(calls: readonly Recorded[], index: number): Record<string, unknown> {
  const call = calls[index]
  assert.ok(call !== undefined, `no request at index ${index}`)
  return call.body as Record<string, unknown>
}

describe('gemini text', () => {
  it('sends the exact URL, header and body, and maps a plain reply', async () => {
    const { ai, calls } = clientFor([
      json({
        candidates: [{ content: { role: 'model', parts: [{ text: 'Hi ' }, { text: 'there' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 },
      }),
    ])
    const result = await ai.text({
      model: 'gemini-2.5-flash',
      system: 'Be brief',
      prompt: 'Say hi',
      temperature: 0.2,
      maxTokens: 50,
    })

    assert.equal(calls[0]?.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent')
    assert.equal(calls[0]?.method, 'POST')
    assert.equal(calls[0]?.headers['x-goog-api-key'], KEY)
    assert.equal(calls[0]?.headers['content-type'], 'application/json')
    assert.deepEqual(calls[0]?.body, {
      contents: [{ role: 'user', parts: [{ text: 'Say hi' }] }],
      systemInstruction: { parts: [{ text: 'Be brief' }] },
      generationConfig: { temperature: 0.2, maxOutputTokens: 50 },
    })
    assert.equal(result.text, 'Hi there')
    assert.deepEqual(result.toolCalls, [])
    assert.deepEqual(result.usage, { inputTokens: 7, outputTokens: 2 })
    assert.equal(result.finishReason, 'stop')
  })

  it('maps MAX_TOKENS and safety finish reasons', async () => {
    const { ai } = clientFor([
      json({ candidates: [{ content: { parts: [{ text: 'cut' }] }, finishReason: 'MAX_TOKENS' }] }),
      json({ candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] }),
    ])
    assert.equal((await ai.text({ model: 'm', prompt: 'x' })).finishReason, 'length')
    assert.equal((await ai.text({ model: 'm', prompt: 'x' })).finishReason, 'content-filter')
  })

  it('sends tools and a forced tool choice, and maps functionCall parts with synthesised ids', async () => {
    const { ai, calls } = clientFor([
      json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                { text: 'Checking.' },
                { functionCall: { name: 'weather', args: { city: 'Jakarta' } } },
                { functionCall: { name: 'time', args: {} } },
              ],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4 },
      }),
    ])
    const result = await ai.text({
      model: 'gemini-2.5-flash',
      prompt: 'Weather?',
      tools: [{ name: 'weather', description: 'Get weather', parameters: { type: 'object' } }],
      toolChoice: { name: 'weather' },
    })

    assert.deepEqual(calls[0]?.body, {
      contents: [{ role: 'user', parts: [{ text: 'Weather?' }] }],
      tools: [{ functionDeclarations: [{ name: 'weather', description: 'Get weather', parameters: { type: 'object' } }] }],
      toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['weather'] } },
    })
    assert.equal(result.text, 'Checking.')
    assert.deepEqual(result.toolCalls, [
      { id: 'weather-0', name: 'weather', arguments: { city: 'Jakarta' } },
      { id: 'time-1', name: 'time', arguments: {} },
    ])
    assert.equal(result.finishReason, 'tool-calls')
  })

  it('maps toolChoice auto and required to AUTO and ANY, and drops tools for none', async () => {
    const { ai, calls } = clientFor([
      json({ candidates: [{ content: { parts: [{ text: 'a' }] }, finishReason: 'STOP' }] }),
      json({ candidates: [{ content: { parts: [{ text: 'b' }] }, finishReason: 'STOP' }] }),
      json({ candidates: [{ content: { parts: [{ text: 'c' }] }, finishReason: 'STOP' }] }),
    ])
    const tools = [{ name: 'weather', description: 'Get weather', parameters: { type: 'object' } }]
    await ai.text({ model: 'm', prompt: 'x', tools, toolChoice: 'auto' })
    await ai.text({ model: 'm', prompt: 'x', tools, toolChoice: 'required' })
    await ai.text({ model: 'm', prompt: 'x', tools, toolChoice: 'none' })

    assert.deepEqual(bodyOf(calls, 0).toolConfig, { functionCallingConfig: { mode: 'AUTO' } })
    assert.deepEqual(bodyOf(calls, 1).toolConfig, { functionCallingConfig: { mode: 'ANY' } })
    assert.equal(bodyOf(calls, 2).tools, undefined)
    assert.equal(bodyOf(calls, 2).toolConfig, undefined)
  })

  it('sends tool results as functionResponse parts named after the matching call', async () => {
    const { ai, calls } = clientFor([json({ candidates: [{ content: { parts: [{ text: 'Sunny' }] }, finishReason: 'STOP' }] })])
    await ai.text({
      model: 'm',
      messages: [
        { role: 'user', content: 'Weather?' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'weather-0', name: 'weather', arguments: { city: 'Jakarta' } }] },
        { role: 'tool', content: '31C', toolCallId: 'weather-0' },
      ],
    })

    assert.deepEqual(calls[0]?.body, {
      contents: [
        { role: 'user', parts: [{ text: 'Weather?' }] },
        { role: 'model', parts: [{ functionCall: { name: 'weather', args: { city: 'Jakarta' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'weather', response: { content: '31C' } } }] },
      ],
    })
  })

  it('asks for JSON with a schema when a response format is set', async () => {
    const { ai, calls } = clientFor([json({ candidates: [{ content: { parts: [{ text: '{}' }] }, finishReason: 'STOP' }] })])
    await ai.text({ model: 'm', prompt: 'x', responseFormat: { type: 'json', schema: { type: 'object' } } })
    assert.deepEqual(bodyOf(calls, 0).generationConfig, {
      responseMimeType: 'application/json',
      responseSchema: { type: 'object' },
    })
  })

  it('never puts the key in the URL', async () => {
    const { ai, calls } = clientFor([json({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })])
    await ai.text({ model: 'gemini-2.5-pro', prompt: 'x' })
    assert.equal(calls[0]?.url.includes(KEY), false)
    assert.equal(calls[0]?.url.includes('key='), false)
  })
})

describe('gemini stream', () => {
  it('streams text and a tool call, split mid-event across chunks', async () => {
    const chunks = [
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hel"}]}}]}\n\n',
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"lo"}]}}]}\n\n',
      'data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"weather","args":{"city":"Jakarta"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":21}}\n\n',
    ]
    const joined = chunks.join('')
    // Split inside the second event's JSON, so one event arrives across two network chunks.
    const splitAt = chunks[0]!.length + 20
    const { ai, calls } = clientFor([sse([joined.slice(0, splitAt), joined.slice(splitAt)])])

    const received: unknown[] = []
    for await (const event of ai.stream({ model: 'gemini-2.5-flash', prompt: 'x' })) received.push(event)

    assert.equal(calls[0]?.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse')
    assert.equal(calls[0]?.headers['x-goog-api-key'], KEY)
    assert.equal(calls[0]?.url.includes(KEY), false)
    assert.deepEqual(received, [
      { type: 'text', delta: 'Hel' },
      { type: 'text', delta: 'lo' },
      { type: 'tool-call', id: 'weather-0', name: 'weather', arguments: { city: 'Jakarta' } },
      { type: 'done', usage: { inputTokens: 12, outputTokens: 21 }, finishReason: 'tool-calls' },
    ])
  })
})

describe('gemini embeddings', () => {
  it('sends batchEmbedContents with the key in the header and maps embeddings in order', async () => {
    const { ai, calls } = clientFor([json({ embeddings: [{ values: [0.1, 0.2] }, { values: [0.3, 0.4] }] })])
    const result = await ai.embed({ provider: 'gemini', model: 'text-embedding-004', input: ['a', 'b'] })

    assert.equal(calls[0]?.url, 'https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:batchEmbedContents')
    assert.equal(calls[0]?.headers['x-goog-api-key'], KEY)
    assert.equal(calls[0]?.url.includes(KEY), false)
    assert.deepEqual(calls[0]?.body, {
      requests: [
        { model: 'models/text-embedding-004', content: { parts: [{ text: 'a' }] } },
        { model: 'models/text-embedding-004', content: { parts: [{ text: 'b' }] } },
      ],
    })
    assert.deepEqual(result.embeddings, [
      [0.1, 0.2],
      [0.3, 0.4],
    ])
  })

  it('wraps a single string input into one request', async () => {
    const { ai, calls } = clientFor([json({ embeddings: [{ values: [0.5] }] })])
    const result = await ai.embed({ provider: 'gemini', model: 'text-embedding-004', input: 'solo' })
    assert.deepEqual(bodyOf(calls, 0).requests, [
      { model: 'models/text-embedding-004', content: { parts: [{ text: 'solo' }] } },
    ])
    assert.deepEqual(result.embeddings, [[0.5]])
  })
})

describe('gemini errors and secrecy', () => {
  it('throws FCT_E158 with provider, status and type meta, and no key anywhere', async () => {
    const { ai, calls } = clientFor([json({ error: { status: 'INVALID_ARGUMENT', message: `bad key ${KEY}` } }, 400)])
    const error = await rejection(ai.text({ model: 'm', prompt: 'x' }))
    assert.ok(error instanceof FactoriaError)
    assert.equal(error.code, 'FCT_E158')
    assert.deepEqual(error.meta, { provider: 'gemini', status: 400 })
    assert.equal(error.message.includes(KEY), false)
    assert.equal(JSON.stringify(error.meta).includes(KEY), false)
    assert.equal(calls[0]?.url.includes(KEY), false)
  })

  it('redacts the key from a network failure message', async () => {
    const failing = (async () => {
      throw new Error(`socket closed while using ${KEY}`)
    }) as typeof globalThis.fetch
    const ai = createAi({ default: 'gemini', providers: { gemini: gemini({ apiKey: KEY }) }, fetch: failing, retries: 0 })
    const error = await rejection(ai.text({ model: 'm', prompt: 'x' }))
    assert.ok(error instanceof FactoriaError)
    assert.equal(error.message.includes(KEY), false)
    assert.match(error.message, /\[redacted\]/)
  })

  it('retries a 503 after the Retry-After delay, then succeeds', async () => {
    const { ai, calls } = clientFor([
      json({ error: { message: 'unavailable' } }, 503, { 'retry-after': '0' }),
      json({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }),
    ])
    const result = await ai.text({ model: 'm', prompt: 'x' })
    assert.equal(result.text, 'ok')
    assert.equal(calls.length, 2)
  })
})
