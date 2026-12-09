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
