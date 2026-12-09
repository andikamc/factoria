import type { AiTool } from './tool.ts'

/** A conversation message. `tool` messages carry a tool result back to the model. */
export interface AiMessage {
  /** Who wrote the message. */
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  /** Text of the message. */
  readonly content: string
  /** For `tool` messages: the id of the tool call this result answers. */
  readonly toolCallId?: string
  /** For `assistant` messages: the tool calls the model made. */
  readonly toolCalls?: readonly AiToolCall[]
}

/** A tool the model may call. `parameters` is a JSON Schema object. */
export interface AiToolDefinition {
  /** Tool name, as the model sees it. */
  readonly name: string
  /** What the tool does; the model reads it to decide when to call the tool. */
  readonly description: string
  /** JSON Schema describing the arguments. */
  readonly parameters: Readonly<Record<string, unknown>>
}

/** A tool call the model asked for. `arguments` is the parsed JSON object. */
export interface AiToolCall {
  /** Provider-assigned id; a tool result must reference it. */
  readonly id: string
  /** Name of the tool to call. */
  readonly name: string
  /** Parsed arguments. */
  readonly arguments: Readonly<Record<string, unknown>>
}

/** Why the model stopped generating. Normalised across providers. */
export type AiFinishReason = 'stop' | 'length' | 'tool-calls' | 'content-filter' | 'other'

/** Token usage of one request. */
export interface AiUsage {
  /** Tokens in the request. */
  readonly inputTokens: number
  /** Tokens generated. */
  readonly outputTokens: number
}

/** Structured-output request: the reply must be JSON, optionally matching `schema`. */
export interface AiResponseFormat {
  /** Always `json` for now. */
  readonly type: 'json'
  /** Optional JSON Schema the reply should match. */
  readonly schema?: Readonly<Record<string, unknown>>
}

/** Options shared by `text` and `stream`. */
export interface AiTextOptions {
  /** Provider name (`openai`, `anthropic`, `gemini`). Defaults to the configured default provider. */
  readonly provider?: string
  /** Model name as the provider knows it. */
  readonly model: string
  /** System instruction. */
  readonly system?: string
  /** Conversation. Use this or `prompt`. */
  readonly messages?: readonly AiMessage[]
  /** A single user prompt. Use this or `messages`. */
  readonly prompt?: string
  /** Sampling temperature. */
  readonly temperature?: number
  /** Upper bound on generated tokens. */
  readonly maxTokens?: number
  /** Tools the model may call. */
  readonly tools?: readonly AiToolDefinition[]
  /** Whether the model must, may or must not call a tool; a name forces that tool. */
  readonly toolChoice?: 'auto' | 'none' | 'required' | { readonly name: string }
  /** Ask for a JSON reply. */
  readonly responseFormat?: AiResponseFormat
  /** Cancels the request. */
  readonly signal?: AbortSignal
}

/** Result of `text`. */
export interface AiTextResult {
  /** Generated text (empty when the model only called tools). */
  readonly text: string
  /** Tool calls the model made. */
  readonly toolCalls: readonly AiToolCall[]
  /** Token usage. */
  readonly usage: AiUsage
  /** Why generation stopped. */
  readonly finishReason: AiFinishReason
  /** The provider's untouched response body. */
  readonly raw: unknown
}

/** One event from `stream`. */
export type AiStreamEvent =
  | { readonly type: 'text'; readonly delta: string }
  | { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly arguments: Readonly<Record<string, unknown>> }
  | { readonly type: 'done'; readonly usage: AiUsage; readonly finishReason: AiFinishReason }

/** Options of `embed`. */
export interface AiEmbedOptions {
  /** Provider name. Defaults to the configured default provider. */
  readonly provider?: string
  /** Embedding model name. */
  readonly model: string
  /** One string or a batch of strings. */
  readonly input: string | readonly string[]
  /** Cancels the request. */
  readonly signal?: AbortSignal
}

/** Result of `embed`. One vector per input, in input order. */
export interface AiEmbedResult {
  /** Embedding vectors. */
  readonly embeddings: readonly (readonly number[])[]
  /** Token usage. */
  readonly usage: AiUsage
}

/** Result of one provider call: the normalised reply and the untouched body. */
export interface ProviderTextResult {
  /** Generated text. */
  readonly text: string
  /** Tool calls the model made. */
  readonly toolCalls: readonly AiToolCall[]
  /** Token usage. */
  readonly usage: AiUsage
  /** Why generation stopped. */
  readonly finishReason: AiFinishReason
  /** The provider's untouched response body. */
  readonly raw: unknown
}

/** A provider adapter: turns Factoria requests into HTTP calls and the replies back. */
export interface AiProvider {
  /** Provider name, as used in `provider:` options. */
  readonly name: string
  /** The API key the adapter was built with. Used only to redact it from errors; never sent anywhere else. */
  readonly secret: string
  /** Sends a text request. */
  text(options: AiTextOptions, http: ProviderHttp): Promise<ProviderTextResult>
  /** Streams a text request. */
  stream(options: AiTextOptions, http: ProviderHttp): AsyncIterable<AiStreamEvent>
  /** Embeds inputs. Providers without embeddings throw `FCT_E158`. */
  embed(options: AiEmbedOptions, http: ProviderHttp): Promise<AiEmbedResult>
}

/** The HTTP capability a provider uses. Built by `http.ts`; the key is redacted from every error. */
export interface ProviderHttp {
  /** Sends a JSON POST and returns the response (after retries). */
  post(url: string, body: unknown, options?: { readonly headers?: Readonly<Record<string, string>>; readonly signal?: AbortSignal }): Promise<Response>
  /** The secret to redact from error messages. */
  readonly secret: string
}

/** Options for `createAi`. */
export interface AiConfig {
  /** Name of the provider used when a call names none. */
  readonly default: string
  /** Provider adapters, keyed by name. Build them with `openai()`, `anthropic()` or `gemini()`. */
  readonly providers: Readonly<Record<string, AiProvider>>
  /** Replaces the global `fetch` (tests use this). */
  readonly fetch?: typeof globalThis.fetch
  /** Request timeout in milliseconds. Default 60000. */
  readonly timeoutMs?: number
  /** Retries after a 429 or 5xx response. Default 2. */
  readonly retries?: number
}

/** The AI client returned by `createAi`. */
export interface Ai {
  /** Sends a text request and waits for the full reply. */
  text(options: AiTextOptions): Promise<AiTextResult>
  /** Streams a text reply as events. */
  stream(options: AiTextOptions): AsyncIterable<AiStreamEvent>
  /** Embeds inputs. */
  embed(options: AiEmbedOptions): Promise<AiEmbedResult>
  /** Runs a tool loop: asks the model, runs its tool calls, and repeats until it answers without tools or `maxSteps` is reached. */
  agent(options: AiAgentOptions): Promise<AiAgentResult>
}

/** Options of `agent`: the text options plus the tools (with `run`) and a step limit. */
export interface AiAgentOptions extends AiTextOptions {
  /** Tools the model may call; each `run` is called by the loop. */
  readonly tools: readonly AiTool[]
  /** Most model calls the loop makes before it stops. Default 5. */
  readonly maxSteps?: number
}

/** One round of `agent`: the calls the model made and the results sent back. */
export interface AiAgentStep {
  /** Tool calls the model made in this round. */
  readonly toolCalls: readonly AiToolCall[]
  /** The result of each call, in order. A failed tool carries `{ error }` instead of its return value. */
  readonly toolResults: readonly unknown[]
}

/** Result of `agent`. */
export interface AiAgentResult {
  /** The model's final text. */
  readonly text: string
  /** Each round of tool calls, in order. */
  readonly steps: readonly AiAgentStep[]
  /** Token usage summed over every model call. */
  readonly usage: AiUsage
  /** Why the loop stopped: the model's own finish reason, or `max_steps` when the limit was reached with tool calls still pending. */
  readonly finishReason: AiFinishReason | 'max_steps'
}

/** Options of the `openai()` provider. */
export interface OpenAiOptions {
  /** API key. Required. */
  readonly apiKey: string
  /** API base URL. Default `https://api.openai.com/v1`. */
  readonly baseUrl?: string
  /** Organization id, sent as `OpenAI-Organization`. */
  readonly organization?: string
}

/** Options of the `anthropic()` provider. */
export interface AnthropicOptions {
  /** API key. Required. Sent only in the `x-api-key` header. */
  readonly apiKey: string
  /** API base URL. Default `https://api.anthropic.com`. */
  readonly baseUrl?: string
  /** Value of the `anthropic-version` header. Default `2023-06-01`. */
  readonly version?: string
}

/** Options of the `gemini()` provider. */
export interface GeminiOptions {
  /** API key. Required. Sent only in the `x-goog-api-key` header, never in a URL. */
  readonly apiKey: string
  /** API base URL. Default `https://generativelanguage.googleapis.com`. */
  readonly baseUrl?: string
}
