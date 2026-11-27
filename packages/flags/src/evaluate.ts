import { bucketOf } from './bucket.ts'
import type { ErrorCode, EvaluationContext, EvaluationDetails, FlagProvider, FlagRecord, FlagRule } from './contracts.ts'

type Kind = 'boolean' | 'string' | 'number' | 'object'

const matches = (kind: Kind, value: unknown): boolean => (kind === 'object' ? typeof value === 'object' && value !== null : typeof value === kind)

function ruleMatches(rule: FlagRule, context: EvaluationContext): boolean {
  const actual = context[rule.attribute]
  if (actual === undefined || actual === null) return rule.operator === 'notEquals' || rule.operator === 'notIn'
  const expected = rule.value
  const list = Array.isArray(expected) ? expected : [expected]
  switch (rule.operator) {
    case 'equals':
      return actual === expected
    case 'notEquals':
      return actual !== expected
    case 'in':
      return list.includes(actual)
    case 'notIn':
      return !list.includes(actual)
    case 'contains':
      return typeof actual === 'string' && typeof expected === 'string' && actual.includes(expected)
    case 'startsWith':
      return typeof actual === 'string' && typeof expected === 'string' && actual.startsWith(expected)
    case 'endsWith':
      return typeof actual === 'string' && typeof expected === 'string' && actual.endsWith(expected)
    case 'gt':
      return typeof actual === 'number' && typeof expected === 'number' && actual > expected
    case 'gte':
      return typeof actual === 'number' && typeof expected === 'number' && actual >= expected
    case 'lt':
      return typeof actual === 'number' && typeof expected === 'number' && actual < expected
    case 'lte':
      return typeof actual === 'number' && typeof expected === 'number' && actual <= expected
    default:
      return false
  }
}

function fallback<T>(flagKey: string, value: T, reason: EvaluationDetails<T>['reason'], errorCode?: ErrorCode, errorMessage?: string): EvaluationDetails<T> {
  return { flagKey, value, reason, ...(errorCode === undefined ? {} : { errorCode }), ...(errorMessage === undefined ? {} : { errorMessage }) }
}

/** Picks the variant for one evaluation. Pure: no I/O, so it is easy to test and the same everywhere. */
export function resolveFlag<T>(flag: FlagRecord, kind: Kind, defaultValue: T, context: EvaluationContext): EvaluationDetails<T> {
  if (!flag.enabled) return fallback(flag.key, defaultValue, 'DISABLED')

  const named = (variant: string, reason: EvaluationDetails<T>['reason']): EvaluationDetails<T> => {
    const hasVariant = Object.hasOwn(flag.variants, variant)
    // Boolean flags need no variants table: `on` is true and `off` is false.
    const value = hasVariant ? flag.variants[variant] : kind === 'boolean' && variant === 'on' ? true : kind === 'boolean' && variant === 'off' ? false : undefined
    if (value === undefined) return fallback(flag.key, defaultValue, 'DEFAULT')
    if (!matches(kind, value)) return fallback(flag.key, defaultValue, 'ERROR', 'TYPE_MISMATCH', `Flag "${flag.key}" variant "${variant}" is not a ${kind}.`)
    return { flagKey: flag.key, value: value as T, variant, reason }
  }

  for (const rule of flag.rules) if (ruleMatches(rule, context)) return named(rule.variant, 'TARGETING_MATCH')

  if (flag.rolloutPercent >= 100) return named('on', 'STATIC')
  if (flag.rolloutPercent <= 0) return named('off', 'STATIC')
  const key = context.targetingKey
  if (key === undefined || key === '') return fallback(flag.key, defaultValue, 'ERROR', 'TARGETING_KEY_MISSING', 'A partial rollout needs a targetingKey.')
  return named(bucketOf(flag.key, key) < flag.rolloutPercent ? 'on' : 'off', 'SPLIT')
}

export async function evaluate<T>(provider: FlagProvider, kind: Kind, key: string, defaultValue: T, context: EvaluationContext): Promise<EvaluationDetails<T>> {
  let flag: FlagRecord | undefined
  try {
    flag = await provider.find(key)
  } catch (error) {
    // A broken provider must never take the app down: serve the default and say why.
    return fallback(key, defaultValue, 'ERROR', 'GENERAL', error instanceof Error ? error.message : String(error))
  }
  if (flag === undefined) return fallback(key, defaultValue, 'ERROR', 'FLAG_NOT_FOUND', `Flag "${key}" does not exist.`)
  return resolveFlag(flag, kind, defaultValue, context)
}
