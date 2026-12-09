import { FactoriaError } from '@factoria-js/core'
import type {
  Ai,
  AiAgentOptions,
  AiAgentResult,
  AiAgentStep,
  AiConfig,
  AiEmbedOptions,
  AiEmbedResult,
  AiMessage,
  AiProvider,
  AiStreamEvent,
  AiTextOptions,
  AiTextResult,
  AiToolCall,
  AiUsage,
  ProviderHttp,
} from './contracts.ts'
import { createHttp } from './http.ts'
import type { AiTool } from './tool.ts'

/**
 * Creates the AI client. Each call goes to the named provider, or to `default` when none is named. The API key of
 * each provider is handed to its HTTP helper for redaction; it never appears in an error.
 */
export function createAi(config: AiConfig): Ai {
  const https = new Map<string, ProviderHttp>()

  const resolve = (name: string | undefined): { provider: AiProvider; http: ProviderHttp } => {
    const providerName = name ?? config.default
    const provider = Object.hasOwn(config.providers, providerName) ? config.providers[providerName] : undefined
    if (provider === undefined) {
      throw new FactoriaError('FCT_E158', `no AI provider named "${providerName}" is configured`, {
        meta: { provider: providerName },
      })
    }
    let http = https.get(providerName)
    if (http === undefined) {
      http = createHttp(providerName, provider.secret, config)
      https.set(providerName, http)
    }
    return { provider, http }
  }

  const ai: Ai = {
    async text(options: AiTextOptions): Promise<AiTextResult> {
      const { provider, http } = resolve(options.provider)
      return provider.text(options, http)
    },

    stream(options: AiTextOptions): AsyncIterable<AiStreamEvent> {
      const { provider, http } = resolve(options.provider)
      return provider.stream(options, http)
    },

    async embed(options: AiEmbedOptions): Promise<AiEmbedResult> {
      const { provider, http } = resolve(options.provider)
      return provider.embed(options, http)
    },

    agent(options: AiAgentOptions): Promise<AiAgentResult> {
      return runAgent((request) => ai.text(request), options)
    },
  }
  return ai
}

/**
 * The tool loop behind `Ai.agent`. Each round asks the model through `text`. When the model makes tool calls, their
 * `run` functions execute and the calls and results go back as messages in the shared format. Stops when the model
 * answers without tool calls, or when `maxSteps` model calls have been made while tool calls are still pending; those
 * last calls are not run. `steps` holds only the rounds whose tools ran. Exported for `fakeAi`.
 */
export async function runAgent(text: (request: AiTextOptions) => Promise<AiTextResult>, options: AiAgentOptions): Promise<AiAgentResult> {
  const { tools, maxSteps = 5, prompt, messages, ...rest } = options
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  const conversation: AiMessage[] = [...(prompt === undefined ? [] : [{ role: 'user' as const, content: prompt }]), ...(messages ?? [])]
  const steps: AiAgentStep[] = []
  let usage: AiUsage = { inputTokens: 0, outputTokens: 0 }

  for (let call = 1; ; call++) {
    const reply = await text({ ...rest, messages: conversation, tools })
    usage = { inputTokens: usage.inputTokens + reply.usage.inputTokens, outputTokens: usage.outputTokens + reply.usage.outputTokens }
    if (reply.toolCalls.length === 0) return { text: reply.text, steps, usage, finishReason: reply.finishReason }
    if (call >= maxSteps) return { text: reply.text, steps, usage, finishReason: 'max_steps' }

    const toolResults: unknown[] = []
    for (const toolCall of reply.toolCalls) toolResults.push(await runTool(byName, toolCall, rest.signal))
    steps.push({ toolCalls: reply.toolCalls, toolResults })
    conversation.push({ role: 'assistant', content: reply.text, toolCalls: reply.toolCalls })
    reply.toolCalls.forEach((toolCall, index) => {
      conversation.push({ role: 'tool', toolCallId: toolCall.id, content: JSON.stringify(toolResults[index] ?? null) })
    })
  }
}

/**
 * Runs one tool call. An unknown tool, or one without `run`, is an FCT_E158 that stops the loop. A failing `run` becomes
 * `{ error }` for the model to read, unless the call was aborted, which stops the loop.
 */
async function runTool(byName: ReadonlyMap<string, AiTool>, call: AiToolCall, signal: AbortSignal | undefined): Promise<unknown> {
  const tool = byName.get(call.name)
  if (tool === undefined || tool.run === undefined) {
    const reason = tool === undefined ? 'is not declared' : 'has no run function'
    throw new FactoriaError('FCT_E158', `agent tool "${call.name}" ${reason}`, { meta: { tool: call.name } })
  }
  try {
    return await tool.run(call.arguments)
  } catch (error) {
    if (signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')) throw error
    return { error: error instanceof Error ? error.message : String(error) }
  }
}
