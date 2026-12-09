# @factoria-js/ai

- **Version**: `1.3.0`
- **Directory**: `packages/ai`
- **Description**: Factoria AI: one interface for OpenAI, Anthropic and Gemini text, tool calls and embeddings, with fakes for tests

## README

# @factoria-js/ai

One interface for OpenAI, Anthropic and Gemini: text, streaming, tool calls, an agent loop and embeddings, plus a fake client for tests. Every provider is called through an injected `fetch`, so tests never touch the network.

## Install

```sh
pnpm add @factoria-js/ai
```

## Create a client

<!-- no-test -->
```ts
import { anthropic, createAi, gemini, openai } from '@factoria-js/ai'

export const ai = createAi({
  default: 'openai',
  providers: {
    openai: openai({ apiKey: process.env.OPENAI_API_KEY ?? '' }),
    anthropic: anthropic({ apiKey: process.env.ANTHROPIC_API_KEY ?? '' }),
    gemini: gemini({ apiKey: process.env.GEMINI_API_KEY ?? '' }),
  },
})
```

Each provider has its own builder:

- `openai({ apiKey, baseUrl?, organization? })`
- `anthropic({ apiKey, baseUrl?, version? })`, where `version` is the `anthropic-version` header (default `2023-06-01`)
- `gemini({ apiKey, baseUrl? })`

`createAi` also takes `fetch`, `timeoutMs` (default 60000) and `retries` (default 2, for 429 and 5xx responses).

## Text

A call goes to `default` unless it names a `provider`. Use `prompt` for one user message, or `messages` for a conversation.

<!-- no-test -->
```ts
const reply = await ai.text({
  model: 'gpt-4o-mini',
  system: 'Answer in one sentence.',
  prompt: 'What is a Factoria plugin?',
  temperature: 0.2,
  maxTokens: 200,
})

console.log(reply.text, reply.usage, reply.finishReason)
```

`finishReason` is one of `stop`, `length`, `tool-calls`, `content-filter` or `other`.

## Stream

<!-- no-test -->
```ts
for await (const event of ai.stream({ provider: 'anthropic', model: 'claude-sonnet-4-5', prompt: 'Hello' })) {
  if (event.type === 'text') process.stdout.write(event.delta)
  if (event.type === 'tool-call') console.log(event.name, event.arguments)
  if (event.type === 'done') console.log(event.usage, event.finishReason)
}
```

Events are `text` (a delta), `tool-call` (a complete call with parsed arguments) and `done` (usage and finish reason, last).

## Tools and the agent loop

`tool()` declares a tool. Its `parameters` is a JSON Schema. `run` is called by `agent` with the parsed arguments.

```ts
import { tool } from '@factoria-js/ai'

export const weather = tool({
  name: 'weather',
  description: 'Get the current temperature for a city',
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  run: ({ city }) => ({ city, tempC: 31 }),
})
```

`agent` runs the loop. It asks the model, runs each tool call, sends the results back in the provider's own format, and repeats until the model answers without tool calls.

<!-- no-test -->
```ts
import { weather } from './weather.ts'

const result = await ai.agent({
  provider: 'anthropic',
  model: 'claude-sonnet-4-5',
  prompt: 'What is the weather in Jakarta?',
  tools: [weather],
  maxSteps: 5,
})

console.log(result.text, result.steps, result.usage)
```

- `maxSteps` (default 5) caps the model calls. When tool calls are still pending at the cap, the loop returns with `finishReason: 'max_steps'` and does not run those calls.
- A tool whose `run` throws sends `{ error: message }` back to the model, so it can recover. An aborted call stops the loop.
- A tool the model names but that was not offered, or that has no `run`, throws FCT_E158 with `meta.tool`.

## Embeddings

Anthropic offers no embeddings; `embed` on it throws FCT_E158 without a request.

<!-- no-test -->
```ts
const vectors = await ai.embed({ provider: 'openai', model: 'text-embedding-3-small', input: ['first', 'second'] })
console.log(vectors.embeddings.length)
```

## Tests with fakeAi

`fakeAi` implements the same `Ai` interface with no network. It answers from scripted replies in order, records every request, and checks them with `assertSent` and `assertNothingSent`. Its `agent` runs the real loop over the scripted `text` replies.

```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fakeAi } from '@factoria-js/ai'

test('answers from the script and records the request', async () => {
  const ai = fakeAi({ responses: [{ text: 'Hello from the fake' }] })
  const reply = await ai.text({ model: 'm', prompt: 'hi' })
  assert.equal(reply.text, 'Hello from the fake')
  ai.assertSent((request) => request.kind === 'text' && request.options.prompt === 'hi')
})
```

A response can also be a function of the request, and `streams` and `embeddings` take scripts in the same way.

## Plugin and environment

`ai()` is a plugin that binds the client as the container key `ai`. It registers a provider for each key that is present, from the config or from the environment:

| Provider  | Config key          | Environment variable |
| --------- | ------------------- | -------------------- |
| openai    | `openai.apiKey`     | `OPENAI_API_KEY`     |
| anthropic | `anthropic.apiKey`  | `ANTHROPIC_API_KEY`  |
| gemini    | `gemini.apiKey`     | `GEMINI_API_KEY`     |

`default` in the config names the default provider. Without it, the first registered provider is the default, in the order openai, anthropic, gemini.

<!-- no-test -->
```ts
import { createApp } from '@factoria-js/core'
import { ai } from '@factoria-js/ai'

const app = createApp({
  name: 'my-app',
  plugins: [ai({ default: 'anthropic', retries: 1 })],
})

await app.run()
const client = app.container.make('ai')
```

## Errors

Every failure is a `FactoriaError` with code `FCT_E158`. Its `meta` holds the provider and, where known, the HTTP `status` and the provider's error `type`, and never the key. The key is removed from every message, including network failures. Other codes come from `@factoria-js/core`.

| Case                                           | `meta`                              |
| ---------------------------------------------- | ----------------------------------- |
| HTTP error after retries                       | `provider`, `status`, `type`        |
| Network failure or timeout                     | `provider`                          |
| Malformed JSON or stream from the provider     | `provider`                          |
| Unknown provider name (an inherited name such as `constructor` too) | `provider`                          |
| Unknown or non-runnable tool in `agent`        | `tool`                              |
| Embeddings requested from Anthropic            | `provider`                          |

## Per-provider notes

- **OpenAI**: Chat Completions and Embeddings. Tools use `function` objects; streamed tool arguments are joined by index.
- **Anthropic**: the Messages API. `max_tokens` is always sent (default 1024). A system message in `messages` is moved to the top-level `system` field. Tool results are sent as `tool_result` blocks in a user message.
- **Gemini**: `generateContent` and `streamGenerateContent?alt=sse`. The key is sent only in `x-goog-api-key`, never in a URL. Gemini sends no call ids, so a call id is `name-N` (its position in the response). Tool results are matched to the function name. A forced tool choice becomes `ANY` with `allowedFunctionNames`.

## Sources

- OpenAI: https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
- OpenAI streaming: https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events
- OpenAI embeddings: https://developers.openai.com/api/reference/resources/embeddings/methods/create
- Anthropic Messages: https://platform.claude.com/docs/en/api/messages
- Anthropic streaming: https://platform.claude.com/docs/en/build-with-claude/streaming
- Anthropic tool use: https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools
- Gemini REST quickstart: https://github.com/google-gemini/cookbook/tree/main/quickstarts/rest
- Gemini API types: https://raw.githubusercontent.com/googleapis/js-genai/main/src/types.ts

## Unverified

These details come from the existing code and were not confirmed against the sources above:

- OpenAI `max_completion_tokens` is the field used for `maxTokens`. It was not checked against the live reference.
- Gemini `usageMetadata.promptTokenCount` and `usageMetadata.candidatesTokenCount` are read for usage. The field names were not checked against the live types file.

## Public entry point

`packages/ai/src/index.ts`

```ts
/**
 * Factoria AI: one interface for OpenAI, Anthropic and Gemini text, tool calls, agents and embeddings, with a fake
 * client for tests.
 */
export { createAi } from './client.ts'
export { fakeAi } from './fake.ts'
export type { FakeAi, FakeAiOptions, FakeEmbedReply, FakeRequest, FakeStream, FakeTextReply } from './fake.ts'
export { ai } from './plugin.ts'
export type { AiPluginConfig, AiProviderSettings } from './plugin.ts'
export { tool } from './tool.ts'
export type { AiTool } from './tool.ts'
export { anthropic } from './providers/anthropic.ts'
export { gemini } from './providers/gemini.ts'
export { openai } from './providers/openai.ts'
export { parseSse } from './sse.ts'
export type { SseEvent } from './sse.ts'
export type {
  Ai,
  AiAgentOptions,
  AiAgentResult,
  AiAgentStep,
  AiConfig,
  AiEmbedOptions,
  AiEmbedResult,
  AiFinishReason,
  AiMessage,
  AiProvider,
  AiResponseFormat,
  AiStreamEvent,
  AiTextOptions,
  AiTextResult,
  AiToolCall,
  AiToolDefinition,
  AiUsage,
  AnthropicOptions,
  GeminiOptions,
  OpenAiOptions,
  ProviderHttp,
  ProviderTextResult,
} from './contracts.ts'
```
