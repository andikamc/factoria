# @factoria-js/ai

- **Version**: `1.1.0`
- **Directory**: `packages/ai`
- **Description**: Factoria AI: one interface for OpenAI, Anthropic and Gemini text, tool calls and embeddings, with fakes for tests

## README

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

## Public entry point

`packages/ai/src/index.ts`

```ts
/**
 * One interface over the OpenAI, Anthropic and Gemini text APIs, including tool calls, plus embeddings.
 *
 * There is no provider SDK: each driver speaks the provider's own HTTP shape with `@factoria-js/http-client`, which
 * already gives a timeout, retries and an SSRF guard to every outbound call. The client never records a message, a
 * tool argument or a response body in an error, because all three can carry a customer's prompt or an API key.
 */
import { FactoriaError, InjectionToken, definePlugin } from '@factoria-js/core'
import type { PluginFactory } from '@factoria-js/core'
import { createHttpClient } from '@factoria-js/http-client'
import type { HttpClient } from '@factoria-js/http-client'

/** The providers this package speaks to. */
export type AiProvider = 'openai' | 'anthropic' | 'gemini'

/** One message of a conversation. */
export interface AiMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  /** The call a `tool` message answers. */
  readonly toolCallId?: string
  /** The tool's name, for `tool` and `assistant` messages. */
  readonly name?: string
}

/** A function the model may call, in JSON Schema. */
export interface ToolDefinition {
  readonly name: string
  readonly description?: string
  readonly parameters: Readonly<Record<string, unknown>>
}

/** A call the model asked for. */
export interface ToolCall {
  readonly id: string
  readonly name: string
  readonly arguments: Readonly<Record<string, unknown>>
}

/** A text request. */
export interface AiRequest {
  readonly model: string
  readonly messages: readonly AiMessage[]
  readonly temperature?: number
  readonly maxTokens?: number
  readonly tools?: readonly ToolDefinition[]
  /** Aborted when the caller gives up, so an abandoned request does not keep the connection open. */
  readonly signal?: AbortSignal
}

/** Tokens in and out, as the provider reports them. */
export interface AiUsage {
  readonly inputTokens: number
  readonly outputTokens: number
}

/** A text result, normalised across providers. */
export interface AiTextResult {
  readonly text: string
  readonly toolCalls: readonly ToolCall[]
  readonly finishReason: 'stop' | 'length' | 'tool_calls' | 'other'
  readonly usage: AiUsage
  readonly model: string
}

/** An embeddings result. */
export interface AiEmbeddingResult {
  readonly embeddings: readonly (readonly number[])[]
  readonly usage: AiUsage
  readonly model: string
}

/** What every driver implements. */
export interface AiClient {
  text(request: AiRequest): Promise<AiTextResult>
  embeddings(request: { readonly model: string; readonly input: readonly string[]; readonly signal?: AbortSignal }): Promise<AiEmbeddingResult>
}

/** Options for {@link createAi}. */
export interface AiOptions {
  readonly provider: AiProvider
  /** The provider's API key. Never logged, never put in an error. */
  readonly apiKey: string
  /** Overrides the provider's default base URL, for a proxy or a local gateway. */
  readonly baseUrl?: string
  /** An HTTP client to use instead of creating one; a test passes a faking client. */
  readonly client?: HttpClient
}

/**
 * The error a refused upstream call becomes. The upstream body is deliberately dropped: it echoes the prompt on
 * several providers and the key on some error pages.
 */
function upstreamFailed(provider: AiProvider, status: number, detail: string): FactoriaError {
  return new FactoriaError('FCT_E107', `The ${provider} request failed (${detail}, HTTP ${status}).`, {
    meta: { provider, status },
  })
}

/** Trims trailing slashes so a base URL with one does not double the separator. */
function trimSlash(url: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === '/') end--
  return url.slice(0, end)
}

/** Reads a JSON body, mapping a parse failure to the provider's error rather than to a raw SyntaxError. */
async function readJson(provider: AiProvider, response: Response): Promise<Record<string, unknown>> {
  if (!response.ok) {
    // The body is read and discarded on purpose: only the status and the provider reach the caller.
    await response.body?.cancel().catch(() => undefined)
    throw upstreamFailed(provider, response.status, 'upstream refused')
  }
  try {
    return (await response.json()) as Record<string, unknown>
  } catch {
    throw upstreamFailed(provider, response.status, 'the response was not JSON')
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** OpenAI and Anthropic both carry tools as JSON strings; a malformed one becomes `{}` rather than throwing. */
function parseArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null) return raw as Record<string, unknown>
  if (typeof raw !== 'string' || raw === '') return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function finishReasonOf(value: unknown): AiTextResult['finishReason'] {
  if (value === 'stop' || value === 'end_turn' || value === 'STOP') return 'stop'
  if (value === 'length' || value === 'max_tokens' || value === 'MAX_TOKENS') return 'length'
  if (value === 'tool_calls' || value === 'tool_use') return 'tool_calls'
  return 'other'
}

function baseUrlOf(options: AiOptions): string {
  if (options.baseUrl !== undefined) return trimSlash(options.baseUrl)
  if (options.provider === 'openai') return 'https://api.openai.com/v1'
  if (options.provider === 'anthropic') return 'https://api.anthropic.com/v1'
  return 'https://generativelanguage.googleapis.com/v1beta'
}

/** Builds the OpenAI and Gemini-compatible tool list from the shared definition. */
function openAiTools(tools: readonly ToolDefinition[] | undefined): unknown {
  if (tools === undefined || tools.length === 0) return undefined
  return tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description ?? '', parameters: tool.parameters } }))
}

function createOpenAi(options: AiOptions, client: HttpClient): AiClient {
  const base = baseUrlOf(options)
  return {
    async text(request) {
      const body: Record<string, unknown> = {
        model: request.model,
        messages: request.messages.map((message) => ({
          role: message.role,
          content: message.content,
          ...(message.toolCallId === undefined ? {} : { tool_call_id: message.toolCallId }),
          ...(message.name === undefined ? {} : { name: message.name }),
        })),
      }
      if (request.temperature !== undefined) body.temperature = request.temperature
      if (request.maxTokens !== undefined) body.max_completion_tokens = request.maxTokens
      const tools = openAiTools(request.tools)
      if (tools !== undefined) {
        body.tools = tools
        body.tool_choice = 'auto'
      }
      const response = await client.post(`${base}/chat/completions`, {
        json: body,
        headers: { authorization: `Bearer ${options.apiKey}` },
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
      const payload = await readJson('openai', response)
      const choice = asRecord((Array.isArray(payload.choices) ? payload.choices[0] : undefined) ?? {})
      const message = asRecord(choice.message)
      const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
      const usage = asRecord(payload.usage)
      return {
        text: asString(message.content),
        toolCalls: rawCalls.map((entry) => {
          const call = asRecord(entry)
          const fn = asRecord(call.function)
          return { id: asString(call.id), name: asString(fn.name), arguments: parseArguments(fn.arguments) }
        }),
        finishReason: finishReasonOf(choice.finish_reason),
        usage: { inputTokens: asNumber(usage.prompt_tokens), outputTokens: asNumber(usage.completion_tokens) },
        model: asString(payload.model) === '' ? request.model : asString(payload.model),
      }
    },
    async embeddings(request) {
      const response = await client.post(`${base}/embeddings`, {
        json: { model: request.model, input: request.input },
        headers: { authorization: `Bearer ${options.apiKey}` },
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
      const payload = await readJson('openai', response)
      const data = Array.isArray(payload.data) ? payload.data : []
      const usage = asRecord(payload.usage)
      return {
        embeddings: data.map((entry) => (Array.isArray(asRecord(entry).embedding) ? (asRecord(entry).embedding as number[]) : [])),
        usage: { inputTokens: asNumber(usage.prompt_tokens), outputTokens: 0 },
        model: request.model,
      }
    },
  }
}

function createAnthropic(options: AiOptions, client: HttpClient): AiClient {
  const base = baseUrlOf(options)
  return {
    async text(request) {
      // Anthropic takes the system prompt as its own field and refuses a `system` role inside `messages`.
      const system = request.messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n')
      const messages = request.messages
        .filter((message) => message.role !== 'system')
        .map((message) => ({ role: message.role === 'assistant' ? 'assistant' : 'user', content: message.content }))
      const body: Record<string, unknown> = { model: request.model, max_tokens: request.maxTokens ?? 1024, messages }
      if (system !== '') body.system = system
      if (request.temperature !== undefined) body.temperature = request.temperature
      if (request.tools !== undefined && request.tools.length > 0) {
        body.tools = request.tools.map((tool) => ({ name: tool.name, description: tool.description ?? '', input_schema: tool.parameters }))
      }
      const response = await client.post(`${base}/messages`, {
        json: body,
        headers: { 'x-api-key': options.apiKey, 'anthropic-version': '2023-06-01' },
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
      const payload = await readJson('anthropic', response)
      const blocks = Array.isArray(payload.content) ? payload.content : []
      let text = ''
      const toolCalls: ToolCall[] = []
      for (const block of blocks) {
        const entry = asRecord(block)
        if (entry.type === 'text') text += asString(entry.text)
        if (entry.type === 'tool_use') toolCalls.push({ id: asString(entry.id), name: asString(entry.name), arguments: parseArguments(entry.input) })
      }
      const usage = asRecord(payload.usage)
      return {
        text,
        toolCalls,
        finishReason: finishReasonOf(payload.stop_reason),
        usage: { inputTokens: asNumber(usage.input_tokens), outputTokens: asNumber(usage.output_tokens) },
        model: asString(payload.model) === '' ? request.model : asString(payload.model),
      }
    },
    async embeddings() {
      // Anthropic publishes no embeddings endpoint, so this is a caller error rather than an upstream one.
      throw new FactoriaError('FCT_E045', 'Anthropic has no embeddings endpoint; use OpenAI or Gemini for embeddings.')
    },
  }
}

function createGemini(options: AiOptions, client: HttpClient): AiClient {
  const base = baseUrlOf(options)
  return {
    async text(request) {
      const system = request.messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n')
      const contents = request.messages
        .filter((message) => message.role !== 'system')
        .map((message) => ({ role: message.role === 'assistant' ? 'model' : 'user', parts: [{ text: message.content }] }))
      const body: Record<string, unknown> = { contents }
      if (system !== '') body.systemInstruction = { parts: [{ text: system }] }
      if (request.temperature !== undefined) body.generationConfig = { temperature: request.temperature, ...(request.maxTokens === undefined ? {} : { maxOutputTokens: request.maxTokens }) }
      else if (request.maxTokens !== undefined) body.generationConfig = { maxOutputTokens: request.maxTokens }
      if (request.tools !== undefined && request.tools.length > 0) {
        body.tools = [{ functionDeclarations: request.tools.map((tool) => ({ name: tool.name, description: tool.description ?? '', parameters: tool.parameters })) }]
      }
      const response = await client.post(`${base}/models/${encodeURIComponent(request.model)}:generateContent`, {
        json: body,
        headers: { 'x-goog-api-key': options.apiKey },
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
      const payload = await readJson('gemini', response)
      const candidate = asRecord((Array.isArray(payload.candidates) ? payload.candidates[0] : undefined) ?? {})
      const parts = Array.isArray(asRecord(candidate.content).parts) ? (asRecord(candidate.content).parts as unknown[]) : []
      let text = ''
      const toolCalls: ToolCall[] = []
      for (const part of parts) {
        const entry = asRecord(part)
        if (typeof entry.text === 'string') text += entry.text
        const call = asRecord(entry.functionCall)
        if (Object.keys(call).length > 0) toolCalls.push({ id: `gemini_${toolCalls.length}`, name: asString(call.name), arguments: parseArguments(call.args) })
      }
      const usage = asRecord(payload.usageMetadata)
      return {
        text,
        toolCalls,
        finishReason: toolCalls.length > 0 ? 'tool_calls' : finishReasonOf(candidate.finishReason),
        usage: { inputTokens: asNumber(usage.promptTokenCount), outputTokens: asNumber(usage.candidatesTokenCount) },
        model: request.model,
      }
    },
    async embeddings(request) {
      const response = await client.post(`${base}/models/${encodeURIComponent(request.model)}:batchEmbedContents`, {
        json: { requests: request.input.map((text) => ({ model: `models/${request.model}`, content: { parts: [{ text }] } })) },
        headers: { 'x-goog-api-key': options.apiKey },
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
      const payload = await readJson('gemini', response)
      const embeddings = Array.isArray(payload.embeddings) ? payload.embeddings : []
      return {
        embeddings: embeddings.map((entry) => (Array.isArray(asRecord(entry).values) ? (asRecord(entry).values as number[]) : [])),
        usage: { inputTokens: 0, outputTokens: 0 },
        model: request.model,
      }
    },
  }
}

/** Creates the client for one provider. See {@link AiOptions}. */
export function createAi(options: AiOptions): AiClient {
  const client = options.client ?? createHttpClient()
  if (options.provider === 'openai') return createOpenAi(options, client)
  if (options.provider === 'anthropic') return createAnthropic(options, client)
  if (options.provider === 'gemini') return createGemini(options, client)
  throw new FactoriaError('FCT_E045', `Unknown AI provider "${String(options.provider)}"; use openai, anthropic or gemini.`)
}

/** A scripted client for tests: it answers in order and records each request without touching the network. */
export interface FakeAiClient extends AiClient {
  readonly requests: readonly { readonly call: 'text' | 'embeddings'; readonly request: unknown }[]
  /** Answers still queued. */
  readonly remaining: number
}

/** One scripted answer: a text result or an embedding result, told apart by the presence of `embeddings`. */
export type FakeAiAnswer = AiTextResult | AiEmbeddingResult

/** A fake client. It throws when the script runs out, so a test cannot silently pass on an unscripted call. */
export function fakeAi(script: readonly FakeAiAnswer[]): FakeAiClient {
  let index = 0
  const requests: { call: 'text' | 'embeddings'; request: unknown }[] = []
  const next = (call: 'text' | 'embeddings', request: unknown): FakeAiAnswer => {
    requests.push({ call, request })
    const answer = script[index]
    if (answer === undefined) throw new FactoriaError('FCT_E045', `fakeAi has no answer for ${call} call ${index + 1}.`)
    index++
    return answer
  }
  return {
    async text(request) {
      const answer = next('text', request)
      if ('embeddings' in answer) throw new FactoriaError('FCT_E045', 'fakeAi was given an embedding answer for a text call.')
      return answer
    },
    async embeddings(request) {
      const answer = next('embeddings', request)
      if (!('embeddings' in answer)) throw new FactoriaError('FCT_E045', 'fakeAi was given a text answer for an embeddings call.')
      return answer
    },
    get requests() {
      return requests
    },
    get remaining() {
      return script.length - index
    },
  }
}

/** The container token the plugin binds: the provider named by `default`, or the only one configured. */
export const AI = new InjectionToken<AiClient>('factoria.ai')

/** Options for the {@link ai} plugin. */
export interface AiConfig {
  readonly providers: Readonly<Partial<Record<AiProvider, AiOptions>>>
  /** The provider `AI` resolves when several are configured. */
  readonly default?: AiProvider
}

/** Binds one {@link AiClient} as `AI`, chosen by `default` or by being the only provider configured. */
export function ai(config: AiConfig): PluginFactory<undefined, unknown> {
  const factory = definePlugin({
    name: '@factoria-js/ai',
    register({ container }) {
      container.singleton(AI, () => {
        const chosen = config.default
        if (chosen !== undefined) {
          const options = config.providers[chosen]
          if (options === undefined) throw new FactoriaError('FCT_E045', `The AI default "${chosen}" has no configuration.`)
          return createAi(options)
        }
        const configured = Object.entries(config.providers).filter(([, options]) => options !== undefined)
        if (configured.length !== 1) {
          throw new FactoriaError('FCT_E045', 'The AI plugin needs a `default` when it configures more than one provider.')
        }
        return createAi(configured[0]![1]!)
      })
    },
  })
  return factory
}
```
