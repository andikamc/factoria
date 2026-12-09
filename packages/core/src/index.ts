/**
 * Public API of `@factoria-js/core`. Internals (`containerControl`, `withOwner`, `setCurrentEnv`,
 * `setCurrentConfig`, `listExtensions`, `validatePluginConfig`) are not exported.
 */
export type * from './contracts.ts'
export { ERROR_CODES, FACTORIA_API_VERSION, TRACING_CHANNELS } from './contracts.ts'
export { availableCpus, containerMemoryBytes, memoryLimitBytes, scaleFromBaseline } from './resources.ts'
export { StallWatchdog } from './watchdog.ts'
export { formatBytes, formatDuration } from './format.ts'
export type { FormatBytesOptions } from './format.ts'
export { batchAsync, mapConcurrent, sleep, withAbort, withTempDir } from './async.ts'

export { FactoriaError, errorFields, explain, isFactoriaError, pluginError, toProblemDetails } from './errors.ts'
export type { ErrorFields, ErrorFieldsOptions } from './errors.ts'
export { defineCommand } from './command.ts'
export type {
  ArgDefinition,
  Command,
  CommandContext,
  CommandDefinition,
  FlagDefinition,
  FlagType,
  FlagValue,
  FlagsShape,
  GlobalFlags,
  InferFlags,
  Output,
} from './command.ts'
export { deprecate, deprecated } from './deprecation.ts'
export type { DeprecationInfo } from './deprecation.ts'
export { InjectionToken, createContainer, inject } from './container.ts'
export {
  createRequestContext,
  currentActor,
  currentContext,
  disposeRequestContext,
  markRequestBound,
  registerContextDisposable,
  requireContext,
  runWithContext,
  setActor,
  warnIfCaptured,
} from './context.ts'
export type { Actor } from './context.ts'
export { memo } from './memo.ts'
export { singleFlight } from './single-flight.ts'
export type { SingleFlightOptions } from './single-flight.ts'
export { createHookRegistry } from './hooks.ts'
export { setTracePropagator, traceAsync, traceCarrier, tracingChannels, withTraceCarrier } from './tracing.ts'
export type { TracePropagator } from './tracing.ts'
export { EventEmitter } from './events.ts'
export { createLogger, redact, redactText } from './logger.ts'
export type { RedactLimits, RedactTextOptions } from './logger.ts'
export { Env, defineEnv, env, loadEnv } from './env.ts'
export type { BooleanOptions, JsonOptions, ListOptions, NumberOptions, SecretOptions, StringOptions, UrlOptions } from './env.ts'
export { config, createConfigRepository, defineConfig, loadConfigDir, mergeConfig } from './config.ts'
export { createEncrypter, createHasher } from './crypto.ts'
export { definePlugin, defineProvider, resolvePluginOrder, satisfiesRange } from './plugins.ts'
export type { ResolvedPlugin } from './plugins.ts'
export { createExtensionRegistry } from './extensions.ts'
export { ConfigToken, EncrypterToken, EventsToken, HasherToken, HooksToken, LoggerToken, RootDirToken, createApp } from './application.ts'
