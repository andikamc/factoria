/**
 * Public contracts of `@factoria-js/flags`: an OpenFeature-compatible evaluation API
 * and the built-in database provider.
 */
import type { Database } from '@factoria-js/database/contracts'

/** Who or what the flag is evaluated for. `targetingKey` (a user id, for example) drives rollouts. */
export interface EvaluationContext {
  readonly targetingKey?: string
  readonly [attribute: string]: unknown
}

/** Why a value was returned (OpenFeature reasons). */
export type EvaluationReason = 'STATIC' | 'DEFAULT' | 'TARGETING_MATCH' | 'SPLIT' | 'DISABLED' | 'ERROR'

export type ErrorCode = 'FLAG_NOT_FOUND' | 'TYPE_MISMATCH' | 'TARGETING_KEY_MISSING' | 'PARSE_ERROR' | 'GENERAL'

/** The result of one evaluation (OpenFeature `ResolutionDetails` plus the flag key). */
export interface EvaluationDetails<T> {
  readonly flagKey: string
  readonly value: T
  readonly variant?: string
  readonly reason: EvaluationReason
  readonly errorCode?: ErrorCode
  readonly errorMessage?: string
}

export type RuleOperator = 'equals' | 'notEquals' | 'in' | 'notIn' | 'contains' | 'startsWith' | 'endsWith' | 'gt' | 'gte' | 'lt' | 'lte'

/** One targeting rule: when `attribute` of the context satisfies `operator`/`value`, serve `variant`. */
export interface FlagRule {
  readonly attribute: string
  readonly operator: RuleOperator
  readonly value: unknown
  readonly variant: string
}

/**
 * One row of `factoria_feature_flags`.
 *
 * Evaluation order: not `enabled` → DISABLED (the caller's default); the first matching `rules` entry →
 * its variant; `rolloutPercent` 100 → `on` for everyone; otherwise the user's stable bucket decides
 * between `on` and `off`. `variants` maps variant names to values; `on` and `off` default to `true`
 * and `false` for boolean flags.
 */
export interface FlagRecord {
  readonly key: string
  readonly enabled: boolean
  /** 0–100. */
  readonly rolloutPercent: number
  readonly variants: Readonly<Record<string, unknown>>
  readonly rules: readonly FlagRule[]
}

/** Where flag definitions come from. */
export interface FlagProvider {
  /** The definition of `key`, or `undefined` when it does not exist. */
  find(key: string): Promise<FlagRecord | undefined>
}

export interface DatabaseProviderOptions {
  /** The connection; resolved on first use. */
  readonly database: () => Database
  /** Default `factoria_feature_flags`. */
  readonly table?: string
}

/** The built-in provider also manages definitions. */
export interface DatabaseFlagProvider extends FlagProvider {
  /** Creates or replaces a flag definition. */
  save(flag: Partial<FlagRecord> & { readonly key: string }): Promise<FlagRecord>
  delete(key: string): Promise<void>
}

/** OpenFeature-style client. */
export interface FlagClient {
  getBooleanValue(key: string, defaultValue: boolean, context?: EvaluationContext): Promise<boolean>
  getStringValue(key: string, defaultValue: string, context?: EvaluationContext): Promise<string>
  getNumberValue(key: string, defaultValue: number, context?: EvaluationContext): Promise<number>
  getObjectValue<T extends object>(key: string, defaultValue: T, context?: EvaluationContext): Promise<T>
  getBooleanDetails(key: string, defaultValue: boolean, context?: EvaluationContext): Promise<EvaluationDetails<boolean>>
  getStringDetails(key: string, defaultValue: string, context?: EvaluationContext): Promise<EvaluationDetails<string>>
  getNumberDetails(key: string, defaultValue: number, context?: EvaluationContext): Promise<EvaluationDetails<number>>
  getObjectDetails<T extends object>(key: string, defaultValue: T, context?: EvaluationContext): Promise<EvaluationDetails<T>>
}

export interface FlagsConfig {
  /** Default: the built-in database provider on the `'db'` binding. */
  readonly provider?: FlagProvider
  /** Context merged under every evaluation's own context (environment, app version, …). */
  readonly defaultContext?: EvaluationContext
  /** Table of the built-in provider. Default `factoria_feature_flags`. */
  readonly table?: string
}

declare module '@factoria-js/core' {
  interface ContainerBindings {
    flags: FlagClient
  }
}
