import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createApp, createLogger } from '@factoria-js/core'
import type { Ai } from '../src/index.ts'
import { ai, fakeAi } from '../src/index.ts'

const ENV_NAMES = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'] as const

/** Saved values of the AI key variables, restored after each test. */
const saved = new Map<string, string | undefined>()

beforeEach(() => {
  for (const name of ENV_NAMES) {
    saved.set(name, process.env[name])
    delete process.env[name]
  }
})

afterEach(() => {
  for (const name of ENV_NAMES) {
    const value = saved.get(name)
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

/** A fetch double that records each URL it is asked for and answers with a plain text reply. */
function recordingFetch(urls: string[]): typeof globalThis.fetch {
  return (async (input: string | URL | Request) => {
    urls.push(String(input))
    const body = String(input).includes('anthropic')
      ? { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }
      : { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof globalThis.fetch
}

/** Builds and starts an app with the `ai` plugin, then returns its container's `ai` binding. */
async function bootWith(config?: Parameters<typeof ai>[0]): Promise<{ client: Ai; shutdown: () => Promise<void> }> {
  const app = createApp({
    name: 'ai-test',
    environment: 'test',
    debug: false,
    processEnv: {},
    loggerInstance: createLogger({ level: 'silent', destination: { write: () => undefined } }),
    plugins: [ai(config)],
  })
  await app.run()
  return {
    client: app.container.make('ai'),
    shutdown: async () => {
      await app.shutdown()
    },
  }
}

describe('@factoria-js/ai plugin', () => {
  it('binds ai from OPENAI_API_KEY in the environment, with openai as the default', async () => {
    process.env.OPENAI_API_KEY = 'sk-env-openai-1234567890'
    const urls: string[] = []
    const { client, shutdown } = await bootWith({ fetch: recordingFetch(urls), retries: 0 })
    try {
      await client.text({ model: 'gpt-4o-mini', prompt: 'x' })
      assert.deepEqual(urls, ['https://api.openai.com/v1/chat/completions'])
    } finally {
      await shutdown()
    }
  })

  it('registers only the providers whose keys are present, and uses the first one as default', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-env-1234567890'
    process.env.GEMINI_API_KEY = 'AIza-env-1234567890'
    const urls: string[] = []
    const { client, shutdown } = await bootWith({ fetch: recordingFetch(urls), retries: 0 })
    try {
      await client.text({ model: 'claude-sonnet-4-5', prompt: 'x' })
      assert.deepEqual(urls, ['https://api.anthropic.com/v1/messages'])
      await assert.rejects(client.text({ provider: 'openai', model: 'm', prompt: 'x' }), /no AI provider named "openai"/)
    } finally {
      await shutdown()
    }
  })

  it('uses the config keys and the configured default, ahead of the environment', async () => {
    process.env.OPENAI_API_KEY = 'sk-env-ignored-1234567890'
    const calls: string[] = []
    const { client, shutdown } = await bootWith({
      default: 'anthropic',
      anthropic: { apiKey: 'sk-ant-config-1234567890' },
      fetch: recordingFetch(calls),
      retries: 0,
    })
    try {
      const result = await client.text({ model: 'claude-sonnet-4-5', prompt: 'hi' })
      assert.equal(result.text, 'ok')
      assert.deepEqual(calls, ['https://api.anthropic.com/v1/messages'])
    } finally {
      await shutdown()
    }
  })

  it('binds a client with no providers when no key is set anywhere', async () => {
    const { client, shutdown } = await bootWith()
    try {
      await assert.rejects(client.text({ model: 'm', prompt: 'x' }), /no AI provider named ""/)
    } finally {
      await shutdown()
    }
  })

  it('fakeAi is a drop-in Ai, so code under test can take either', async () => {
    const fake: Ai = fakeAi({ responses: [{ text: 'stubbed' }] })
    assert.equal((await fake.text({ model: 'm', prompt: 'x' })).text, 'stubbed')
  })
})
