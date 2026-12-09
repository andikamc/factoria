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
  GeminiOptions,
  ProviderHttp,
  ProviderTextResult,
} from '../contracts.ts'
import { parseSse } from '../sse.ts'

/** Default Gemini API base URL. */
const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com'

/** One part of a Gemini content entry. */
type Part = Record<string, unknown>

/** One Gemini content entry: a role and its parts. */
interface GeminiContent {
  readonly role: 'user' | 'model'
  readonly parts: Part[]
}

/**
 * The Gemini provider (generateContent, streaming with `alt=sse`, function calling and batch embeddings). The API key
 * is sent only in the `x-goog-api-key` header; it never appears in a URL.
 * Source: https://ai.google.dev/api/generate-content and https://ai.google.dev/api/embeddings
 */
export function gemini(options: GeminiOptions): AiProvider {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const headers: Record<string, string> = { 'x-goog-api-key': options.apiKey }

  return {
    name: 'gemini',
    secret: options.apiKey,

    async text(request: AiTextOptions, http: ProviderHttp): Promise<ProviderTextResult> {
      const response = await http.post(modelUrl(baseUrl, request.model, 'generateContent'), contentBody(request), { headers, signal: request.signal })
      return mapGenerateResponse(await readJson(response))
    },

    async *stream(request: AiTextOptions, http: ProviderHttp): AsyncIterable<AiStreamEvent> {
      const response = await http.post(modelUrl(baseUrl, request.model, 'streamGenerateContent', '?alt=sse'), contentBody(request), {
        headers,
        signal: request.signal,
      })
      if (response.body === null) throw malformed('gemini stream has no body')
      let usage = { inputTokens: 0, outputTokens: 0 }
      let finishReason: AiFinishReason = 'other'
      let ordinal = 0
      let hasToolCall = false

      for await (const event of parseSse(response.body)) {
        const chunk = asRecord(parseJson(event.data))
        const candidate = firstCandidate(chunk)
        for (const part of partsOf(candidate)) {
          if (typeof part.text === 'string' && part.text !== '') yield { type: 'text', delta: part.text }
          if (part.functionCall !== undefined) {
            const call = toToolCall(part.functionCall, ordinal++)
            hasToolCall = true
            yield { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }
          }
        }
        if (typeof candidate.finishReason === 'string') finishReason = mapFinish(candidate.finishReason)
        const chunkUsage = readUsage(chunk)
        if (chunkUsage !== undefined) usage = chunkUsage
      }
      yield { type: 'done', usage, finishReason: hasToolCall && finishReason === 'stop' ? 'tool-calls' : finishReason }
    },

    async embed(request: AiEmbedOptions, http: ProviderHttp): Promise<AiEmbedResult> {
      const inputs = typeof request.input === 'string' ? [request.input] : request.input
      const model = `models/${request.model}`
      const body = { requests: inputs.map((text) => ({ model, content: { parts: [{ text }] } })) }
      const response = await http.post(modelUrl(baseUrl, request.model, 'batchEmbedContents'), body, { headers, signal: request.signal })
      const raw = asRecord(await readJson(response))
      const embeddings = Array.isArray(raw.embeddings) ? raw.embeddings.map(asRecord) : []
      return {
        embeddings: embeddings.map((item) => {
          if (!Array.isArray(item.values)) throw malformed('gemini embedding is missing')
          return item.values as number[]
        }),
        usage: { inputTokens: 0, outputTokens: 0 },
      }
    },
  }
}

/** The URL of one model method. The key is never added here; it travels in the header. */
function modelUrl(baseUrl: string, model: string, method: string, query = ''): string {
  return `${baseUrl}/v1beta/models/${model}:${method}${query}`
}

/** Builds the generateContent request body from the request's system, prompt, messages, tools and options. */
function contentBody(request: AiTextOptions): Record<string, unknown> {
  const system = systemText(request)
  const tools = request.toolChoice === 'none' ? [] : (request.tools ?? [])
  const generationConfig = generationOptions(request)
  return {
    contents: toContents(request),
    ...(system === '' ? {} : { systemInstruction: { parts: [{ text: system }] } }),
    ...(tools.length === 0
      ? {}
      : {
          tools: [{ functionDeclarations: tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })) }],
        }),
    ...(request.toolChoice === undefined || request.toolChoice === 'none' || tools.length === 0 ? {} : { toolConfig: toToolConfig(request.toolChoice) }),
    ...(Object.keys(generationConfig).length === 0 ? {} : { generationConfig }),
  }
}

/** The generation settings of a request. Empty when none is set. */
function generationOptions(request: AiTextOptions): Record<string, unknown> {
  return {
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.maxTokens === undefined ? {} : { maxOutputTokens: request.maxTokens }),
    ...(request.responseFormat === undefined ? {} : { responseMimeType: 'application/json' }),
    ...(request.responseFormat?.schema === undefined ? {} : { responseSchema: request.responseFormat.schema }),
  }
}

/** Joins the request's `system` and any system-role messages; Gemini takes one `systemInstruction`. */
function systemText(request: AiTextOptions): string {
  const parts = [request.system, ...(request.messages ?? []).filter((message) => message.role === 'system').map((message) => message.content)]
  return parts.filter((part): part is string => part !== undefined && part !== '').join('\n\n')
}

/** Converts the prompt and messages into Gemini contents. Consecutive tool results share one `user` content. */
function toContents(request: AiTextOptions): GeminiContent[] {
  const out: GeminiContent[] = []
  const names = new Map<string, string>()
  if (request.prompt !== undefined) out.push({ role: 'user', parts: [{ text: request.prompt }] })
  for (const message of request.messages ?? []) {
    if (message.role === 'system') continue
    if (message.role === 'tool') {
      const part: Part = { functionResponse: { name: toolName(message, names), response: { content: message.content } } }
      const last = out.at(-1)
      if (last?.role === 'user' && last.parts.every((item) => item.functionResponse !== undefined)) last.parts.push(part)
      else out.push({ role: 'user', parts: [part] })
      continue
    }
    out.push(toContent(message, names))
  }
  return out
}

/** Converts one user, assistant or model message. Assistant tool calls become `functionCall` parts; their names are remembered. */
function toContent(message: AiMessage, names: Map<string, string>): GeminiContent {
  if (message.role === 'assistant') {
    const calls = message.toolCalls ?? []
    for (const call of calls) names.set(call.id, call.name)
    return {
      role: 'model',
      parts: [
        ...(message.content === '' ? [] : [{ text: message.content }]),
        ...calls.map((call) => ({ functionCall: { name: call.name, args: call.arguments } })),
      ],
    }
  }
  return { role: 'user', parts: [{ text: message.content }] }
}

/** The function name a tool result answers. Gemini matches results by name, so the name comes from the matching call. */
function toolName(message: AiMessage, names: Map<string, string>): string {
  const id = message.toolCallId ?? ''
  return names.get(id) ?? id.replace(/-\d+$/, '')
}

/** Maps the Factoria tool choice to Gemini's `toolConfig`. A forced tool is `ANY` limited to that name. */
function toToolConfig(choice: Exclude<NonNullable<AiTextOptions['toolChoice']>, 'none'>): Record<string, unknown> {
  if (choice === 'auto') return { functionCallingConfig: { mode: 'AUTO' } }
  if (choice === 'required') return { functionCallingConfig: { mode: 'ANY' } }
  return { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [choice.name] } }
}

/** Reads a response body as JSON, turning a failure into FCT_E158. */
async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    throw malformed('gemini returned invalid JSON')
  }
}

/** Maps a non-streaming generateContent response to the Factoria result. */
function mapGenerateResponse(raw: unknown): ProviderTextResult {
  const candidate = firstCandidate(asRecord(raw))
  let text = ''
  const toolCalls: AiToolCall[] = []
  for (const part of partsOf(candidate)) {
    if (typeof part.text === 'string') text += part.text
    if (part.functionCall !== undefined) toolCalls.push(toToolCall(part.functionCall, toolCalls.length))
  }
  const finish = typeof candidate.finishReason === 'string' ? mapFinish(candidate.finishReason) : 'other'
  return {
    text,
    toolCalls,
    usage: readUsage(asRecord(raw)) ?? { inputTokens: 0, outputTokens: 0 },
    finishReason: toolCalls.length > 0 && finish === 'stop' ? 'tool-calls' : finish,
    raw,
  }
}

/**
 * Converts one Gemini function call. Gemini sends no call id, so one is synthesised as `name-ordinal`; it is stable
 * within a response.
 */
function toToolCall(functionCall: unknown, ordinal: number): AiToolCall {
  const call = asRecord(functionCall)
  const name = String(call.name ?? '')
  const args = call.args === undefined ? {} : call.args
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw malformed('gemini function arguments are not an object')
  return { id: `${name}-${ordinal}`, name, arguments: args as Record<string, unknown> }
}

/** Maps a Gemini finish reason to the Factoria one. */
function mapFinish(reason: string): AiFinishReason {
  switch (reason) {
    case 'STOP':
      return 'stop'
    case 'MAX_TOKENS':
      return 'length'
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'content-filter'
    default:
      return 'other'
  }
}

/** Reads `usageMetadata` from a response or stream chunk, when one is present. */
function readUsage(raw: Record<string, unknown>): { inputTokens: number; outputTokens: number } | undefined {
  const usage = raw.usageMetadata
  if (typeof usage !== 'object' || usage === null) return undefined
  const counts = usage as { promptTokenCount?: unknown; candidatesTokenCount?: unknown }
  return { inputTokens: Number(counts.promptTokenCount ?? 0), outputTokens: Number(counts.candidatesTokenCount ?? 0) }
}

/** Reads the first candidate of a response, or an empty object when there is none. */
function firstCandidate(raw: Record<string, unknown>): { content?: unknown; finishReason?: unknown } {
  const candidates = Array.isArray(raw.candidates) ? raw.candidates : []
  return asRecord(candidates[0])
}

/** Reads the parts of a candidate's content as objects. */
function partsOf(candidate: { content?: unknown }): Part[] {
  const parts = asRecord(candidate.content).parts
  return Array.isArray(parts) ? parts.map(asRecord) : []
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
    throw malformed('gemini returned invalid JSON')
  }
}

/** A malformed-response error for this provider. Carries no request data. */
function malformed(message: string): FactoriaError {
  return new FactoriaError('FCT_E158', message, { meta: { provider: 'gemini' } })
}
