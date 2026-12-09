import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { anthropic, createAi, fakeAi, openai, tool } from '../src/index.ts'

const KEY = 'sk-agent-SECRET-1234567890'

describe('provider lookup', () => {
  for (const name of ['constructor', '__proto__', 'toString']) {
    it(`"${name}" is not a provider: it is the not-found error, not an inherited member`, async () => {
      const ai = createAi({ default: 'openai', providers: { openai: openai({ apiKey: KEY }) }, fetch: fakeFetch([json({})]).fetch })
      await assert.rejects(ai.text({ provider: name, model: 'm', messages: [{ role: 'user', content: 'hi' }] }), (error: unknown) => {
        assert.ok(error instanceof FactoriaError)
        assert.equal(error.code, 'FCT_E158')
        assert.match(error.message, /no AI provider named/)
        return true
      })
    })
  }
})

interface Recorded {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

/** A fetch double that records each call and answers with the scripted responses in order. */
function fakeFetch(responses: Array<() => Response>): { fetch: typeof globalThis.fetch; calls: Recorded[] } {
  const calls: Recorded[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: { ...(init?.headers as Record<string, string>) },
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    })
    const next = responses.shift()
    if (next === undefined) throw new Error('unexpected extra request')
    return next()
  }) as typeof globalThis.fetch
  return { fetch, calls }
}

function json(body: unknown): () => Response {
  return () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

const weather = tool({
  name: 'weather',
  description: 'Get the weather for a city',
  parameters: { type: 'object', properties: { city: { type: 'string' } } },
  run: ({ city }) => ({ city, tempC: 31 }),
})

/** Builds an OpenAI-shaped reply that asks for a tool call. */
function openAiToolCall(id: string, name: string, args: string): unknown {
  return {
    choices: [
      { message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: args } }] }, finish_reason: 'tool_calls' },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 2 },
  }
}

function openAiText(text: string): unknown {
  return { choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 3 } }
}

describe('agent loop over OpenAI', () => {
  it('runs a tool, sends its result back in the tool message format, and answers in two steps', async () => {
    const recorder = fakeFetch([
      json(openAiToolCall('call_1', 'weather', '{"city":"Jakarta"}')),
      json(openAiText('It is 31C in Jakarta.')),
    ])
    const ai = createAi({ default: 'openai', providers: { openai: openai({ apiKey: KEY }) }, fetch: recorder.fetch })

    const result = await ai.agent({ model: 'gpt-4o-mini', prompt: 'Weather in Jakarta?', tools: [weather] })

    assert.equal(result.text, 'It is 31C in Jakarta.')
    assert.equal(result.finishReason, 'stop')
    assert.deepEqual(result.usage, { inputTokens: 14, outputTokens: 5 })
    assert.equal(result.steps.length, 1)
    assert.deepEqual(result.steps[0]?.toolResults, [{ city: 'Jakarta', tempC: 31 }])

    const second = recorder.calls[1]?.body as { messages: unknown[] }
    assert.deepEqual(second.messages, [
      { role: 'user', content: 'Weather in Jakarta?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Jakarta"}' } }],
      },
      { role: 'tool', content: '{"city":"Jakarta","tempC":31}', tool_call_id: 'call_1' },
    ])
  })
})

describe('agent loop over Anthropic', () => {
  it('sends the tool result as a tool_result block in a user message on the second request', async () => {
    const recorder = fakeFetch([
      json({
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Jakarta' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 5, output_tokens: 2 },
      }),
      json({ content: [{ type: 'text', text: 'It is 31C.' }], stop_reason: 'end_turn', usage: { input_tokens: 9, output_tokens: 3 } }),
    ])
    const ai = createAi({ default: 'anthropic', providers: { anthropic: anthropic({ apiKey: KEY }) }, fetch: recorder.fetch })

    const result = await ai.agent({ model: 'claude-sonnet-4-5', prompt: 'Weather?', tools: [weather] })

    assert.equal(result.text, 'It is 31C.')
    assert.equal(result.finishReason, 'stop')
    const second = recorder.calls[1]?.body as { messages: unknown[] }
    assert.deepEqual(second.messages, [
      { role: 'user', content: 'Weather?' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Jakarta' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '{"city":"Jakarta","tempC":31}' }] },
    ])
  })
})

describe('agent limits and errors', () => {
  it('stops with max_steps when tool calls keep coming, and does not run the last round', async () => {
    let runs = 0
    const counting = tool({
      name: 'count',
      description: 'Counts',
      parameters: { type: 'object' },
      run: () => {
        runs += 1
        return { runs }
      },
    })
    const ai = fakeAi({
      responses: [
        { toolCalls: [{ id: 'a', name: 'count', arguments: {} }], finishReason: 'tool-calls' },
        { toolCalls: [{ id: 'b', name: 'count', arguments: {} }], finishReason: 'tool-calls' },
      ],
    })

    const result = await ai.agent({ model: 'm', prompt: 'x', tools: [counting], maxSteps: 2 })

    assert.equal(result.finishReason, 'max_steps')
    assert.equal(result.steps.length, 1)
    assert.equal(runs, 1)
  })

  it('turns a failing tool into an error result the model can read, and keeps going', async () => {
    const failing = tool({
      name: 'weather',
      description: 'Weather',
      parameters: { type: 'object' },
      run: () => {
        throw new Error('upstream is down')
      },
    })
    const ai = fakeAi({
      responses: [
        { toolCalls: [{ id: 'c1', name: 'weather', arguments: {} }], finishReason: 'tool-calls' },
        { text: 'Sorry, the weather service is down.' },
      ],
    })

    const result = await ai.agent({ model: 'm', prompt: 'x', tools: [failing] })

    assert.deepEqual(result.steps[0]?.toolResults, [{ error: 'upstream is down' }])
    assert.equal(result.text, 'Sorry, the weather service is down.')
  })

  it('rethrows an AbortError from a tool instead of turning it into a result', async () => {
    const aborting = tool({
      name: 'slow',
      description: 'Slow',
      parameters: { type: 'object' },
      run: () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        throw error
      },
    })
    const ai = fakeAi({ responses: [{ toolCalls: [{ id: 's1', name: 'slow', arguments: {} }], finishReason: 'tool-calls' }] })
    await assert.rejects(ai.agent({ model: 'm', prompt: 'x', tools: [aborting] }), (error: unknown) => error instanceof Error && error.name === 'AbortError')
  })

  it('throws FCT_E158 with the tool name for a tool the model was never offered', async () => {
    const ai = fakeAi({ responses: [{ toolCalls: [{ id: 'u1', name: 'ghost', arguments: {} }], finishReason: 'tool-calls' }] })
    const error = await ai.agent({ model: 'm', prompt: 'x', tools: [weather] }).then(
      () => assert.fail('expected a rejection'),
      (caught: unknown) => caught,
    )
    assert.ok(error instanceof FactoriaError)
    assert.equal(error.code, 'FCT_E158')
    assert.deepEqual(error.meta, { tool: 'ghost' })
  })

  it('throws FCT_E158 for a declared tool that has no run function', async () => {
    const declaredOnly = tool({ name: 'remote', description: 'Runs elsewhere', parameters: { type: 'object' } })
    const ai = fakeAi({ responses: [{ toolCalls: [{ id: 'r1', name: 'remote', arguments: {} }], finishReason: 'tool-calls' }] })
    const error = await ai.agent({ model: 'm', prompt: 'x', tools: [declaredOnly] }).then(
      () => assert.fail('expected a rejection'),
      (caught: unknown) => caught,
    )
    assert.ok(error instanceof FactoriaError)
    assert.equal(error.code, 'FCT_E158')
    assert.deepEqual(error.meta, { tool: 'remote' })
  })
})

describe('fakeAi', () => {
  it('answers from the scripted replies in order and records every request', async () => {
    const ai = fakeAi({ responses: [{ text: 'one' }, (request) => ({ text: `two for ${request.model}` })] })
    assert.equal((await ai.text({ model: 'a', prompt: 'x' })).text, 'one')
    assert.equal((await ai.text({ model: 'b', prompt: 'y' })).text, 'two for b')
    assert.equal(ai.requests.length, 2)
    assert.equal(ai.requests[1]?.kind, 'text')
  })

  it('replays scripted stream events', async () => {
    const ai = fakeAi({
      streams: [[{ type: 'text', delta: 'hi' }, { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' }]],
    })
    const events: unknown[] = []
    for await (const event of ai.stream({ model: 'm', prompt: 'x' })) events.push(event)
    assert.deepEqual(events, [
      { type: 'text', delta: 'hi' },
      { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
    ])
    assert.equal(ai.requests[0]?.kind, 'stream')
  })

  it('answers embed from the script and records the request', async () => {
    const ai = fakeAi({ embeddings: [{ embeddings: [[0.1, 0.2]] }] })
    const result = await ai.embed({ model: 'e', input: 'x' })
    assert.deepEqual(result.embeddings, [[0.1, 0.2]])
    assert.equal(ai.requests[0]?.kind, 'embed')
  })

  it('assertSent passes on a matching request and throws otherwise; assertNothingSent guards silence', async () => {
    const ai = fakeAi({ responses: [{ text: 'ok' }] })
    ai.assertNothingSent()
    await ai.text({ model: 'gpt-x', prompt: 'hello' })
    ai.assertSent((request) => request.kind === 'text' && request.options.model === 'gpt-x')
    assert.throws(() => ai.assertSent((request) => request.kind === 'embed'), FactoriaError)
    assert.throws(() => ai.assertNothingSent(), FactoriaError)
  })

  it('runs the agent loop over scripted replies with no network', async () => {
    const ai = fakeAi({
      responses: [{ toolCalls: [{ id: 'f1', name: 'weather', arguments: { city: 'Bali' } }], finishReason: 'tool-calls' }, { text: 'Hot.' }],
    })
    const result = await ai.agent({ model: 'm', prompt: 'x', tools: [weather] })
    assert.equal(result.text, 'Hot.')
    assert.deepEqual(result.steps[0]?.toolResults, [{ city: 'Bali', tempC: 31 }])
    assert.equal(ai.requests[0]?.kind, 'agent')
  })
})
