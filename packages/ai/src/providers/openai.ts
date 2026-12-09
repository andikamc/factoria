import { FactoriaError } from '@factoria-js/core'
import type {
  AiEmbedOptions,
  AiEmbedResult,
  AiFinishReason,
  AiMessage,
  AiProvider,
  AiStreamEvent,
  AiTextOptions,
  AiToolCall,
  OpenAiOptions,
  ProviderHttp,
  ProviderTextResult,
} from '../contracts.ts'
import { parseSse } from '../sse.ts'

/** Default OpenAI API base URL. */
const DEFAULT_BASE_URL = 'https://api.openai.com/v1'

/**
 * The OpenAI provider (Chat Completions and Embeddings). Source:
 * https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
 * and https://developers.openai.com/api/reference/resources/embeddings/methods/create
 */
export function openai(options: OpenAiOptions): AiProvider {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const headers: Record<string, string> = {
    authorization: `Bearer ${options.apiKey}`,
    ...(options.organization === undefined ? {} : { 'OpenAI-Organization': options.organization }),
  }

  return {
    name: 'openai',
    secret: options.apiKey,

    async text(request: AiTextOptions, http: ProviderHttp): Promise<ProviderTextResult> {
      const response = await http.post(`${baseUrl}/chat/completions`, chatBody(request, false), { headers, signal: request.signal })
      return mapChatResponse(await readJson(response))
    },

    async *stream(request: AiTextOptions, http: ProviderHttp): AsyncIterable<AiStreamEvent> {
      const response = await http.post(`${baseUrl}/chat/completions`, chatBody(request, true), { headers, signal: request.signal })
      if (response.body === null) throw malformed('openai stream has no body')
      const calls = new Map<number, { id: string; name: string; arguments: string }>()
      let usage = { inputTokens: 0, outputTokens: 0 }
      let finishReason: AiFinishReason = 'other'

      for await (const event of parseSse(response.body)) {
        if (event.data === '[DONE]') break
        const chunk = parseJson(event.data)
        const choice = firstChoice(chunk)
        const delta = choice?.delta
        if (typeof delta?.content === 'string' && delta.content !== '') {
          yield { type: 'text', delta: delta.content }
        }
        if (Array.isArray(delta?.tool_calls)) {
          for (const partial of delta.tool_calls as Array<Record<string, unknown>>) {
            accumulateToolCall(calls, partial)
          }
        }
        if (typeof choice?.finish_reason === 'string') finishReason = mapFinish(choice.finish_reason)
        const chunkUsage = readUsage(chunk)
        if (chunkUsage !== undefined) usage = chunkUsage
      }

      for (const call of calls.values()) {
        yield { type: 'tool-call', id: call.id, name: call.name, arguments: parseArguments(call.arguments) }
      }
      yield { type: 'done', usage, finishReason: calls.size > 0 && finishReason === 'stop' ? 'tool-calls' : finishReason }
    },

    async embed(request: AiEmbedOptions, http: ProviderHttp): Promise<AiEmbedResult> {
      const body = { model: request.model, input: request.input }
      const response = await http.post(`${baseUrl}/embeddings`, body, { headers, signal: request.signal })
      const raw = (await readJson(response)) as { data?: Array<{ embedding?: unknown; index?: unknown }>; usage?: { prompt_tokens?: unknown } }
      const data = Array.isArray(raw.data) ? raw.data.toSorted((a, b) => Number(a.index) - Number(b.index)) : []
      return {
        embeddings: data.map((item) => {
          if (!Array.isArray(item.embedding)) throw malformed('openai embedding is missing')
          return item.embedding as number[]
        }),
        usage: { inputTokens: Number(raw.usage?.prompt_tokens ?? 0), outputTokens: 0 },
      }
    },
  }
}

/** Builds the Chat Completions request body. `max_completion_tokens` is the limit field (see README). */
function chatBody(request: AiTextOptions, stream: boolean): Record<string, unknown> {
  const messages = toMessages(request)
  return {
    model: request.model,
    messages,
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.maxTokens === undefined ? {} : { max_completion_tokens: request.maxTokens }),
    ...(request.tools === undefined || request.tools.length === 0
      ? {}
      : {
          tools: request.tools.map((tool) => ({
            type: 'function',
            function: { name: tool.name, description: tool.description, parameters: tool.parameters },
          })),
        }),
    ...(request.toolChoice === undefined ? {} : { tool_choice: toToolChoice(request.toolChoice) }),
    ...(request.responseFormat === undefined
      ? {}
      : {
          response_format:
            request.responseFormat.schema === undefined
              ? { type: 'json_object' }
              : { type: 'json_schema', json_schema: { name: 'response', schema: request.responseFormat.schema } },
        }),
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  }
}

/** Converts the request's system, prompt and messages into OpenAI message objects. */
function toMessages(request: AiTextOptions): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  if (request.system !== undefined) out.push({ role: 'system', content: request.system })
  if (request.prompt !== undefined) out.push({ role: 'user', content: request.prompt })
  for (const message of request.messages ?? []) out.push(toMessage(message))
  return out
}

/** Converts one Factoria message to OpenAI's shape, keeping tool calls and tool-result ids. */
function toMessage(message: AiMessage): Record<string, unknown> {
  if (message.role === 'tool') return { role: 'tool', content: message.content, tool_call_id: message.toolCallId }
  if (message.role === 'assistant' && message.toolCalls !== undefined && message.toolCalls.length > 0) {
    return {
      role: 'assistant',
      content: message.content === '' ? null : message.content,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      })),
    }
  }
  return { role: message.role, content: message.content }
}

/** Maps the Factoria tool choice to OpenAI's `tool_choice`. */
function toToolChoice(choice: NonNullable<AiTextOptions['toolChoice']>): unknown {
  if (typeof choice === 'string') return choice
  return { type: 'function', function: { name: choice.name } }
}

/** Reads a response body as JSON, turning a failure into FCT_E158. */
async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    throw malformed('openai returned invalid JSON')
  }
}

/** Maps a non-streaming Chat Completions response to the Factoria result. */
function mapChatResponse(raw: unknown): ProviderTextResult {
  const choice = firstChoice(raw)
  const message = choice?.message as { content?: unknown; tool_calls?: unknown } | undefined
  const toolCalls = Array.isArray(message?.tool_calls)
    ? (message.tool_calls as Array<Record<string, unknown>>).map(toToolCall)
    : []
  const finish = typeof choice?.finish_reason === 'string' ? mapFinish(choice.finish_reason) : 'other'
  return {
    text: typeof message?.content === 'string' ? message.content : '',
    toolCalls,
    usage: readUsage(raw) ?? { inputTokens: 0, outputTokens: 0 },
    finishReason: toolCalls.length > 0 && finish === 'stop' ? 'tool-calls' : finish,
    raw,
  }
}

/** Converts one OpenAI tool call. Arguments arrive as a JSON string. */
function toToolCall(call: Record<string, unknown>): AiToolCall {
  const fn = (call.function ?? {}) as { name?: unknown; arguments?: unknown }
  return {
    id: String(call.id ?? ''),
    name: String(fn.name ?? ''),
    arguments: parseArguments(typeof fn.arguments === 'string' ? fn.arguments : '{}'),
  }
}

/** Adds one streamed tool-call fragment to its slot, keyed by `index`. */
function accumulateToolCall(
  calls: Map<number, { id: string; name: string; arguments: string }>,
  partial: Record<string, unknown>,
): void {
  const index = Number(partial.index ?? 0)
  const slot = calls.get(index) ?? { id: '', name: '', arguments: '' }
  const fn = (partial.function ?? {}) as { name?: unknown; arguments?: unknown }
  if (typeof partial.id === 'string') slot.id = partial.id
  if (typeof fn.name === 'string') slot.name += fn.name
  if (typeof fn.arguments === 'string') slot.arguments += fn.arguments
  calls.set(index, slot)
}

/** Parses a JSON object of tool arguments; an empty string means no arguments. */
function parseArguments(text: string): Readonly<Record<string, unknown>> {
  if (text.trim() === '') return {}
  const parsed: unknown = parseJson(text)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw malformed('openai tool arguments are not an object')
  return parsed as Record<string, unknown>
}

/** Parses JSON from the provider, turning a failure into FCT_E158. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw malformed('openai returned invalid JSON')
  }
}

/** Reads the first choice of a response, if present. */
function firstChoice(raw: unknown): { message?: unknown; delta?: { content?: unknown; tool_calls?: unknown }; finish_reason?: unknown } | undefined {
  const choices = (raw as { choices?: unknown } | undefined)?.choices
  return Array.isArray(choices) ? (choices[0] as ReturnType<typeof firstChoice>) : undefined
}

/** Reads `usage` from a response or stream chunk, when one is present. */
function readUsage(raw: unknown): { inputTokens: number; outputTokens: number } | undefined {
  const usage = (raw as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } } | undefined)?.usage
  if (usage === undefined || usage === null) return undefined
  return { inputTokens: Number(usage.prompt_tokens ?? 0), outputTokens: Number(usage.completion_tokens ?? 0) }
}

/** Maps an OpenAI finish reason to the Factoria one. */
function mapFinish(reason: string): AiFinishReason {
  switch (reason) {
    case 'stop':
      return 'stop'
    case 'length':
      return 'length'
    case 'tool_calls':
    case 'function_call':
      return 'tool-calls'
    case 'content_filter':
      return 'content-filter'
    default:
      return 'other'
  }
}

/** A malformed-response error for this provider. Carries no request data. */
function malformed(message: string): FactoriaError {
  return new FactoriaError('FCT_E158', message, { meta: { provider: 'openai' } })
}
