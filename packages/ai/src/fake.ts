import { FactoriaError } from '@factoria-js/core'
import type {
  Ai,
  AiAgentOptions,
  AiAgentResult,
  AiEmbedOptions,
  AiEmbedResult,
  AiFinishReason,
  AiStreamEvent,
  AiTextOptions,
  AiTextResult,
  AiToolCall,
  AiUsage,
} from './contracts.ts'
import { runAgent } from './client.ts'

/** A scripted reply: a text result, or a function that builds one from the request. Missing fields take defaults. */
export type FakeTextReply = Partial<Omit<AiTextResult, 'raw'>> & { readonly raw?: unknown }

/** A scripted stream: the events a stream yields, in order. */
export type FakeStream = readonly AiStreamEvent[]

/** A scripted embedding reply. */
export type FakeEmbedReply = Partial<AiEmbedResult>

/** Options of `fakeAi`. Each script is consumed in order; an empty script answers with a default reply. */
export interface FakeAiOptions {
  /** Replies for `text` and `agent`, in order. A function receives the request it answers. */
  readonly responses?: ReadonlyArray<FakeTextReply | ((request: AiTextOptions) => FakeTextReply)>
  /** Event lists for `stream`, in order. */
  readonly streams?: ReadonlyArray<FakeStream | ((request: AiTextOptions) => FakeStream)>
  /** Replies for `embed`, in order. A function receives the request it answers. */
  readonly embeddings?: ReadonlyArray<FakeEmbedReply | ((request: AiEmbedOptions) => FakeEmbedReply)>
}

/** The fake client: the `Ai` interface, plus what was sent and assertions over it. */
export interface FakeAi extends Ai {
  /** Every request sent, in order, as the caller passed it. */
  readonly requests: readonly FakeRequest[]
  /** Throws unless some request matches the predicate. */
  assertSent(predicate: (request: FakeRequest) => boolean): void
  /** Throws if any request was sent. */
  assertNothingSent(): void
}

/** A recorded call: which method it was and the options it was given. */
export type FakeRequest =
  | { readonly kind: 'text'; readonly options: AiTextOptions }
  | { readonly kind: 'stream'; readonly options: AiTextOptions }
  | { readonly kind: 'embed'; readonly options: AiEmbedOptions }
  | { readonly kind: 'agent'; readonly options: AiAgentOptions }

/**
 * A test double for `Ai`: no network, scripted replies in order, and every request recorded. Use it in place of
 * `createAi` to test code that calls the model. `agent` runs the real tool loop over the scripted `text` replies.
 */
export function fakeAi(options: FakeAiOptions = {}): FakeAi {
  const requests: FakeRequest[] = []
  const responses = [...(options.responses ?? [])]
  const streams = [...(options.streams ?? [])]
  const embeddings = [...(options.embeddings ?? [])]

  const nextText = (request: AiTextOptions): AiTextResult => {
    const scripted = responses.shift()
    const reply = typeof scripted === 'function' ? scripted(request) : scripted
    return toTextResult(reply ?? {})
  }

  const text = (request: AiTextOptions): Promise<AiTextResult> => {
    requests.push({ kind: 'text', options: request })
    return Promise.resolve(nextText(request))
  }

  const ai: FakeAi = {
    requests,
    text,

    stream(request: AiTextOptions): AsyncIterable<AiStreamEvent> {
      requests.push({ kind: 'stream', options: request })
      const scripted = streams.shift()
      const events = typeof scripted === 'function' ? scripted(request) : (scripted ?? [{ type: 'done', usage: zeroUsage(), finishReason: 'stop' }])
      return (async function* () {
        for (const event of events) yield event
      })()
    },

    embed(request: AiEmbedOptions): Promise<AiEmbedResult> {
      requests.push({ kind: 'embed', options: request })
      const scripted = embeddings.shift()
      const reply = typeof scripted === 'function' ? scripted(request) : scripted
      return Promise.resolve({ embeddings: reply?.embeddings ?? [], usage: reply?.usage ?? zeroUsage() })
    },

    agent(request: AiAgentOptions): Promise<AiAgentResult> {
      requests.push({ kind: 'agent', options: request })
      return runAgent((step) => Promise.resolve(nextText(step)), request)
    },

    assertSent(predicate) {
      if (!requests.some(predicate)) throw new FactoriaError('FCT_E158', 'fakeAi: no request matched the assertion', { meta: { provider: 'fake' } })
    },

    assertNothingSent() {
      if (requests.length > 0) {
        throw new FactoriaError('FCT_E158', `fakeAi: expected no requests, found ${requests.length}`, { meta: { provider: 'fake' } })
      }
    },
  }
  return ai
}

/** Fills a partial reply with empty defaults. */
function toTextResult(reply: FakeTextReply): AiTextResult {
  return {
    text: reply.text ?? '',
    toolCalls: reply.toolCalls ?? [],
    usage: reply.usage ?? zeroUsage(),
    finishReason: reply.finishReason ?? defaultFinish(reply.toolCalls ?? []),
    raw: reply.raw ?? null,
  }
}

/** `tool-calls` when there are tool calls, otherwise `stop`. */
function defaultFinish(toolCalls: readonly AiToolCall[]): AiFinishReason {
  return toolCalls.length > 0 ? 'tool-calls' : 'stop'
}

/** A zero usage record. */
function zeroUsage(): AiUsage {
  return { inputTokens: 0, outputTokens: 0 }
}
