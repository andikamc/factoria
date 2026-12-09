import { FactoriaError } from '@factoria-js/core'
import type {
  AiEmbedResult,
  AiFinishReason,
  AiMessage,
  AiProvider,
  AiStreamEvent,
  AiTextOptions,
  AiToolCall,
  AnthropicOptions,
  ProviderHttp,
  ProviderTextResult,
} from '../contracts.ts'
import { parseSse } from '../sse.ts'

/** Default Anthropic API base URL. */
const DEFAULT_BASE_URL = 'https://api.anthropic.com'
/** Default value of the `anthropic-version` header. */
const DEFAULT_VERSION = '2023-06-01'
/** The Messages API requires `max_tokens`; this is sent when the caller sets no limit. */
const DEFAULT_MAX_TOKENS = 1024

/** One content block of a message: text, a tool call the assistant made, or a tool result. */
type Block = Record<string, unknown>

/** One message in the Messages API shape. Tool results are user messages holding `tool_result` blocks. */
interface AnthropicMessage {
  readonly role: 'user' | 'assistant'
  content: string | Block[]
}

/**
 * The Anthropic provider (Messages API, streaming and tool use). Anthropic offers no embeddings, so `embed` is refused.
 * Source: https://docs.anthropic.com/en/api/messages and https://docs.anthropic.com/en/api/messages-streaming
 */
export function anthropic(options: AnthropicOptions): AiProvider {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const headers: Record<string, string> = {
    'x-api-key': options.apiKey,
    'anthropic-version': options.version ?? DEFAULT_VERSION,
  }

  return {
    name: 'anthropic',
    secret: options.apiKey,

    async text(request: AiTextOptions, http: ProviderHttp): Promise<ProviderTextResult> {
      const response = await http.post(`${baseUrl}/v1/messages`, messagesBody(request, false), { headers, signal: request.signal })
      return mapMessageResponse(await readJson(response))
    },

    async *stream(request: AiTextOptions, http: ProviderHttp): AsyncIterable<AiStreamEvent> {
      const response = await http.post(`${baseUrl}/v1/messages`, messagesBody(request, true), { headers, signal: request.signal })
      if (response.body === null) throw malformed('anthropic stream has no body')
      const blocks = new Map<number, { id: string; name: string; json: string }>()
      let usage = { inputTokens: 0, outputTokens: 0 }
      let finishReason: AiFinishReason = 'other'

      for await (const event of parseSse(response.body)) {
        const data = asRecord(parseJson(event.data))
        if (data.type === 'message_start') {
          usage = { ...usage, inputTokens: Number(asRecord(asRecord(data.message).usage).input_tokens ?? 0) }
        } else if (data.type === 'content_block_start') {
          const block = asRecord(data.content_block)
          if (block.type === 'tool_use') {
            blocks.set(blockIndex(data), { id: String(block.id ?? ''), name: String(block.name ?? ''), json: '' })
          }
        } else if (data.type === 'content_block_delta') {
          const delta = asRecord(data.delta)
          if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text !== '') {
            yield { type: 'text', delta: delta.text }
          }
          if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            const slot = blocks.get(blockIndex(data))
            if (slot !== undefined) slot.json += delta.partial_json
          }
        } else if (data.type === 'content_block_stop') {
          const index = blockIndex(data)
          const slot = blocks.get(index)
          if (slot !== undefined) {
            blocks.delete(index)
            yield { type: 'tool-call', id: slot.id, name: slot.name, arguments: parseInput(slot.json) }
          }
        } else if (data.type === 'message_delta') {
          const delta = asRecord(data.delta)
          if (typeof delta.stop_reason === 'string') finishReason = mapStop(delta.stop_reason)
          const output = asRecord(data.usage).output_tokens
          if (output !== undefined) usage = { ...usage, outputTokens: Number(output) }
        } else if (data.type === 'message_stop') {
          break
        } else if (data.type === 'error') {
          throw streamError(asRecord(data.error))
        }
      }
      yield { type: 'done', usage, finishReason }
    },

    embed(): Promise<AiEmbedResult> {
      return Promise.reject(new FactoriaError('FCT_E158', 'Anthropic does not offer embeddings', { meta: { provider: 'anthropic' } }))
    },
  }
}

/** Builds the Messages API request body. `system` is top-level; tools are dropped when the tool choice is `none`. */
function messagesBody(request: AiTextOptions, stream: boolean): Record<string, unknown> {
  const system = systemText(request)
  const tools = request.toolChoice === 'none' ? [] : (request.tools ?? [])
  return {
    model: request.model,
    max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
    ...(system === '' ? {} : { system }),
    messages: toMessages(request),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(tools.length === 0
      ? {}
      : {
          tools: tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })),
          ...(request.toolChoice === undefined ? {} : { tool_choice: toToolChoice(request.toolChoice) }),
        }),
    ...(stream ? { stream: true } : {}),
  }
}

/** Joins the request's `system` and any system-role messages; Anthropic takes one top-level system string. */
function systemText(request: AiTextOptions): string {
  const parts = [request.system, ...(request.messages ?? []).filter((message) => message.role === 'system').map((message) => message.content)]
  return parts.filter((part): part is string => part !== undefined && part !== '').join('\n\n')
}

/** Converts the prompt and messages into Messages API messages. Consecutive tool results share one user message. */
function toMessages(request: AiTextOptions): AnthropicMessage[] {
  const out: AnthropicMessage[] = []
  if (request.prompt !== undefined) out.push({ role: 'user', content: request.prompt })
  for (const message of request.messages ?? []) {
    if (message.role === 'system') continue
    if (message.role === 'tool') {
      const result: Block = { type: 'tool_result', tool_use_id: message.toolCallId ?? '', content: message.content }
      const last = out.at(-1)
      if (last?.role === 'user' && Array.isArray(last.content)) last.content.push(result)
      else out.push({ role: 'user', content: [result] })
      continue
    }
    out.push(toMessage(message))
  }
  return out
}

/** Converts one user or assistant message. Assistant tool calls become `tool_use` blocks after any text. */
function toMessage(message: AiMessage): AnthropicMessage {
  const role = message.role === 'assistant' ? 'assistant' : 'user'
  if (role === 'assistant' && message.toolCalls !== undefined && message.toolCalls.length > 0) {
    return {
      role,
      content: [
        ...(message.content === '' ? [] : [{ type: 'text', text: message.content }]),
        ...message.toolCalls.map((call) => ({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments })),
      ],
    }
  }
  return { role, content: message.content }
}

/** Maps the Factoria tool choice to Anthropic's `tool_choice`. */
function toToolChoice(choice: NonNullable<AiTextOptions['toolChoice']>): Record<string, unknown> {
  if (choice === 'auto') return { type: 'auto' }
  if (choice === 'required') return { type: 'any' }
  if (choice === 'none') return { type: 'none' }
  return { type: 'tool', name: choice.name }
}

/** Reads a response body as JSON, turning a failure into FCT_E158. */
async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    throw malformed('anthropic returned invalid JSON')
  }
}

/** Maps a non-streaming Messages response to the Factoria result. Text blocks are joined in order. */
function mapMessageResponse(raw: unknown): ProviderTextResult {
  const body = asRecord(raw)
  const blocks = Array.isArray(body.content) ? body.content.map(asRecord) : []
  let text = ''
  const toolCalls: AiToolCall[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') text += block.text
    if (block.type === 'tool_use') {
      toolCalls.push({ id: String(block.id ?? ''), name: String(block.name ?? ''), arguments: toArguments(block.input) })
    }
  }
  const usage = asRecord(body.usage)
  return {
    text,
    toolCalls,
    usage: { inputTokens: Number(usage.input_tokens ?? 0), outputTokens: Number(usage.output_tokens ?? 0) },
    finishReason: typeof body.stop_reason === 'string' ? mapStop(body.stop_reason) : 'other',
    raw,
  }
}

/** Maps an Anthropic stop reason to the Factoria one. */
function mapStop(reason: string): AiFinishReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop'
    case 'max_tokens':
      return 'length'
    case 'tool_use':
      return 'tool-calls'
    case 'refusal':
      return 'content-filter'
    default:
      return 'other'
  }
}

/** Reads the `index` of a stream event, which addresses one content block. */
function blockIndex(data: Record<string, unknown>): number {
  return Number(data.index ?? 0)
}

/** Parses a streamed tool input. Its JSON arrives in fragments; an empty string means no arguments. */
function parseInput(text: string): Readonly<Record<string, unknown>> {
  if (text.trim() === '') return {}
  return toArguments(parseJson(text))
}

/** Checks that a tool input is a JSON object. */
function toArguments(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw malformed('anthropic tool input is not an object')
  return value as Record<string, unknown>
}

/** Builds the FCT_E158 error for an `error` event in the stream. Carries the error type only, never the message. */
function streamError(error: Record<string, unknown>): FactoriaError {
  const type = typeof error.type === 'string' ? error.type : undefined
  return new FactoriaError('FCT_E158', 'anthropic stream reported an error', {
    meta: { provider: 'anthropic', ...(type === undefined ? {} : { type }) },
  })
}

/** Treats a value as a JSON object; anything else becomes an empty object. */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** Parses JSON from the provider, turning a failure into FCT_E158. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw malformed('anthropic returned invalid JSON')
  }
}

/** A malformed-response error for this provider. Carries no request data. */
function malformed(message: string): FactoriaError {
  return new FactoriaError('FCT_E158', message, { meta: { provider: 'anthropic' } })
}
