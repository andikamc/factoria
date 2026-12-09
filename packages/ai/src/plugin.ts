import { definePlugin } from '@factoria-js/core'
import { createAi } from './client.ts'
import type { Ai, AiProvider } from './contracts.ts'
import { anthropic } from './providers/anthropic.ts'
import { gemini } from './providers/gemini.ts'
import { openai } from './providers/openai.ts'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    ai: Ai
  }
}

/** Settings of one provider. Its `apiKey` falls back to the environment variable for that provider. */
export interface AiProviderSettings {
  /** API key. Default: the provider's environment variable. */
  readonly apiKey?: string
  /** API base URL, when the provider's default is not wanted. */
  readonly baseUrl?: string
}

/** Options of the `ai()` plugin. Every field is optional: with no config, keys come from the environment. */
export interface AiPluginConfig {
  /** Name of the provider used when a call names none. Default: the first configured provider. */
  readonly default?: string
  /** OpenAI settings. Registered when a key is present. */
  readonly openai?: AiProviderSettings
  /** Anthropic settings. Registered when a key is present. */
  readonly anthropic?: AiProviderSettings
  /** Gemini settings. Registered when a key is present. */
  readonly gemini?: AiProviderSettings
  /** Replaces the global `fetch` (tests use this). */
  readonly fetch?: typeof globalThis.fetch
  /** Request timeout in milliseconds. Default 60000. */
  readonly timeoutMs?: number
  /** Retries after a 429 or 5xx response. Default 2. */
  readonly retries?: number
}

/** The environment variable each provider reads its key from when the config sets none. */
const ENV_KEYS = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY' } as const

const aiPlugin = definePlugin<AiPluginConfig | undefined>({
  name: '@factoria-js/ai',
  register({ container, config }) {
    // Keys are read here, when the plugin registers, so a test can set them before the app is built.
    container.singleton('ai', () => createAi(buildConfig(config ?? {})))
  },
})

/**
 * Builds the client config: each provider whose key is present (from the config or its environment variable) is
 * registered, and the default is the configured name or the first registered provider.
 */
function buildConfig(config: AiPluginConfig): Parameters<typeof createAi>[0] {
  const providers: Record<string, AiProvider> = {}
  const shared = {
    ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
    ...(config.retries === undefined ? {} : { retries: config.retries }),
  }
  const openaiKey = config.openai?.apiKey ?? process.env[ENV_KEYS.openai]
  if (openaiKey) providers.openai = openai({ apiKey: openaiKey, ...(config.openai?.baseUrl === undefined ? {} : { baseUrl: config.openai.baseUrl }) })
  const anthropicKey = config.anthropic?.apiKey ?? process.env[ENV_KEYS.anthropic]
  if (anthropicKey) providers.anthropic = anthropic({ apiKey: anthropicKey, ...(config.anthropic?.baseUrl === undefined ? {} : { baseUrl: config.anthropic.baseUrl }) })
  const geminiKey = config.gemini?.apiKey ?? process.env[ENV_KEYS.gemini]
  if (geminiKey) providers.gemini = gemini({ apiKey: geminiKey, ...(config.gemini?.baseUrl === undefined ? {} : { baseUrl: config.gemini.baseUrl }) })
  const first = Object.keys(providers)[0] ?? ''
  return { default: config.default ?? first, providers, ...shared }
}

/**
 * The `@factoria-js/ai` plugin: binds `'ai'` (the {@link Ai} client). Providers are registered for each key that is
 * present in the config or in `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `GEMINI_API_KEY`. The default provider is
 * `default` from the config, otherwise the first registered one.
 */
export function ai(config?: AiPluginConfig) {
  return aiPlugin(config)
}
