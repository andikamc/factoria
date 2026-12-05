# @factoria-js/ai

One interface for OpenAI, Anthropic and Gemini: text, tool calls and embeddings, plus a fake for tests. No provider
SDK; every call goes through `@factoria-js/http-client`, so it gets a timeout, retries and the SSRF guard.

```ts
import { createAi, fakeAi } from '@factoria-js/ai'

const openai = createAi({ provider: 'openai', apiKey: process.env.OPENAI_API_KEY ?? '' })
const faked = fakeAi([{ text: 'hello', toolCalls: [], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 }, model: 'm' }])
void openai
void faked
```

`text()` normalises the three wire shapes: OpenAI's `choices[0].message`, Anthropic's `content[]` blocks with the
system prompt lifted out of `messages`, and Gemini's `candidates[0].content.parts[]`. Tool arguments arrive as JSON
strings on OpenAI and Anthropic and are parsed for you.

`embeddings()` covers OpenAI `/embeddings` and Gemini `:batchEmbedContents`. Anthropic publishes no embeddings
endpoint, so that call is a caller error rather than an upstream one.

A non-2xx becomes a `FactoriaError` that carries the provider and the status and **never** the upstream body, the
prompt or the key — all three appear in some provider error pages.

`fakeAi(script)` answers in order, records every request and refuses to run out silently, so a test cannot pass on an
unscripted call. The `ai()` plugin binds one client as `AI`, chosen by `default`.
