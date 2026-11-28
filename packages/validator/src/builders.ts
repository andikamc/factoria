/**
 * The `schema` builder object: every factory of the locked `SchemaBuilder` contract.
 *
 * Outputs are always fresh, prototype-less objects, so a parsed value can never inherit a
 * polluted prototype from its input.
 */
import type { StandardSchemaV1 } from '@factoria-js/core'
import type {
  ArraySchema,
  DateOnlySchema,
  DateRangeOptions,
  Infer,
  InferInput,
  NumberSchema,
  ObjectInput,
  ObjectOutput,
  ObjectSchema,
  ObjectShape,
  Schema,
  SchemaBuilder,
  StringSchema,
} from './contracts.ts'
import {
  baseConfig,
  BaseSchema,
  INVALID,
  runChild,
  type Check,
  type Kernel,
  type SchemaConfig,
  type SchemaIssue,
} from './schema.ts'

/** Keys that must never reach an output object, whatever the input claims. */
const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/** Own keys of `value` that are safe to copy. */
function safeKeys(value: object): string[] {
  return Object.keys(value).filter((key) => !UNSAFE_KEYS.has(key))
}

/** Reads an own property without consulting the prototype chain. */
function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined
}

/** A fresh prototype-less object. */
function fresh(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ─────────────────────────────────────────────────────────────────────────────
// Checks
// ─────────────────────────────────────────────────────────────────────────────

function stringCheck(test: (value: string) => boolean, message: string): Check {
  return (value) => (typeof value === 'string' && test(value) ? null : message)
}

function numberCheck(test: (value: number) => boolean, message: string): Check {
  return (value) => (typeof value === 'number' && test(value) ? null : message)
}

function arrayLengthCheck(test: (value: unknown[]) => boolean, message: string): Check {
  return (value) => (Array.isArray(value) && test(value) ? null : message)
}

function patternCheck(pattern: RegExp, message: string, maxLength?: number): Check {
  return (value) => {
    if (typeof value !== 'string') return message
    if (maxLength !== undefined && value.length > maxLength) return message
    // Reset per call so a global or sticky pattern cannot leak state between values.
    pattern.lastIndex = 0
    return pattern.test(value) ? null : message
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// String
// ─────────────────────────────────────────────────────────────────────────────

/** One `@`, no whitespace, a dot in the domain. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/
/** RFC 4122 shape, any version and any variant (the nil UUID included). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** An absolute `http:` or `https:` URL. */
function isHttpUrl(value: string): boolean {
  if (!URL.canParse(value)) return false
  const { protocol } = new URL(value)
  return protocol === 'http:' || protocol === 'https:'
}

/** String schema; `trim`/`toLowerCase` run before the checks, in the order they were added. */
class StringSchemaImpl extends BaseSchema<string, string> implements StringSchema {
  min(length: number, message?: string): StringSchema {
    return this.addCheck(stringCheck((value) => value.length >= length, message ?? `Must be at least ${length} characters`), { minLength: length })
  }

  max(length: number, message?: string): StringSchema {
    return this.addCheck(stringCheck((value) => value.length <= length, message ?? `Must be at most ${length} characters`), { maxLength: length })
  }

  length(length: number, message?: string): StringSchema {
    return this.addCheck(stringCheck((value) => value.length === length, message ?? `Must be exactly ${length} characters`), { minLength: length, maxLength: length })
  }

  email(message?: string): StringSchema {
    return this.addCheck(patternCheck(EMAIL_PATTERN, message ?? 'Invalid email address', 254), { format: 'email' })
  }

  url(message?: string): StringSchema {
    return this.addCheck((value) => (typeof value === 'string' && isHttpUrl(value) ? null : (message ?? 'Invalid URL')), { format: 'uri' })
  }

  uuid(message?: string): StringSchema {
    return this.addCheck(patternCheck(UUID_PATTERN, message ?? 'Invalid UUID'), { format: 'uuid' })
  }

  regex(pattern: RegExp, message?: string): StringSchema {
    return this.addCheck(patternCheck(pattern, message ?? 'Invalid format'), { pattern: pattern.source })
  }

  trim(): StringSchema {
    return this.addPreprocess((value) => (typeof value === 'string' ? value.trim() : value))
  }

  toLowerCase(): StringSchema {
    return this.addPreprocess((value) => (typeof value === 'string' ? value.toLowerCase() : value))
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Number / boolean
// ─────────────────────────────────────────────────────────────────────────────

/** Parses a numeric string; rejects `''` and non-finite results. */
function toNumber(value: unknown): number | typeof INVALID {
  if (typeof value === 'number') return Number.isFinite(value) ? value : INVALID
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : INVALID
  }
  return INVALID
}

function numberKernel(coerce: boolean, message: string): Kernel {
  return (value, path, issues) => {
    const parsed = coerce ? toNumber(value) : typeof value === 'number' && Number.isFinite(value) ? value : INVALID
    if (parsed === INVALID) {
      issues.push({ message, path })
      return INVALID
    }
    return parsed
  }
}

/** Number schema with ordered numeric checks. */
class NumberSchemaImpl extends BaseSchema<number, number> implements NumberSchema {
  min(value: number, message?: string): NumberSchema {
    return this.addCheck(numberCheck((input) => input >= value, message ?? `Must be at least ${value}`), { minimum: value })
  }

  max(value: number, message?: string): NumberSchema {
    return this.addCheck(numberCheck((input) => input <= value, message ?? `Must be at most ${value}`), { maximum: value })
  }

  int(message?: string): NumberSchema {
    return this.addCheck(numberCheck(Number.isInteger, message ?? 'Must be an integer'), { type: 'integer' })
  }

  positive(message?: string): NumberSchema {
    return this.addCheck(numberCheck((input) => input > 0, message ?? 'Must be positive'), { exclusiveMinimum: 0 })
  }
}

function booleanKernel(message: string, coerce: boolean): Kernel {
  return (value, path, issues) => {
    if (typeof value === 'boolean') return value
    if (coerce) {
      if (value === 'true' || value === '1') return true
      if (value === 'false' || value === '0') return false
    }
    issues.push({ message, path })
    return INVALID
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Array
// ─────────────────────────────────────────────────────────────────────────────

function arrayKernel(item: StandardSchemaV1): Kernel {
  return (value, path, issues) => {
    if (!Array.isArray(value)) {
      issues.push({ message: 'Expected array', path })
      return INVALID
    }
    // Every item is validated, so every item's issues are collected.
    return value.map((entry, index) => runChild(item, entry, [...path, index], issues))
  }
}

/** Array schema over a single item schema. */
class ArraySchemaImpl<Item extends StandardSchemaV1>
  extends BaseSchema<InferInput<Item>[], Infer<Item>[]>
  implements ArraySchema<Item>
{
  readonly item: Item

  constructor(item: Item, config: SchemaConfig) {
    super('array', arrayKernel(item), config)
    this.item = item
  }

  min(length: number, message?: string): ArraySchema<Item> {
    return this.addCheck(
      arrayLengthCheck((value) => value.length >= length, message ?? `Must have at least ${length} items`),
      { minItems: length },
    ) as unknown as ArraySchema<Item>
  }

  max(length: number, message?: string): ArraySchema<Item> {
    return this.addCheck(
      arrayLengthCheck((value) => value.length <= length, message ?? `Must have at most ${length} items`),
      { maxItems: length },
    ) as unknown as ArraySchema<Item>
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Object
// ─────────────────────────────────────────────────────────────────────────────

function objectKernel(shape: ObjectShape): Kernel {
  const fields = safeKeys(shape)
  const fieldSet = new Set(fields)
  return (value, path, issues, config) => {
    if (!isPlainObject(value)) {
      issues.push({ message: 'Expected object', path })
      return INVALID
    }
    const output = fresh()
    for (const key of fields) {
      const field = shape[key]
      if (field === undefined) continue
      const present = Object.hasOwn(value, key)
      const result = runChild(field, present ? own(value, key) : undefined, [...path, key], issues)
      if (result === INVALID) continue
      // An absent optional key stays absent; a present key keeps even an explicit `undefined`.
      if (present || result !== undefined) output[key] = result
    }
    for (const key of safeKeys(value)) {
      if (fieldSet.has(key)) continue
      if (config.unknownKeys === 'strict') issues.push({ message: 'Unknown key', path: [...path, key] })
      else if (config.unknownKeys === 'passthrough') output[key] = own(value, key)
    }
    return output
  }
}

/** Object schema over a shape, producing a prototype-less object. */
class ObjectSchemaImpl<S extends ObjectShape>
  extends BaseSchema<ObjectInput<S>, ObjectOutput<S>>
  implements ObjectSchema<S>
{
  readonly shape: S

  constructor(shape: S, config: SchemaConfig) {
    super('object', objectKernel(shape), config)
    this.shape = shape
  }

  strip(): ObjectSchema<S> {
    return this.with({ unknownKeys: 'strip', optionalOf: undefined }) as unknown as ObjectSchema<S>
  }

  strict(): ObjectSchema<S> {
    return this.with({ unknownKeys: 'strict', optionalOf: undefined }) as unknown as ObjectSchema<S>
  }

  passthrough(): ObjectSchema<S> {
    return this.with({ unknownKeys: 'passthrough', optionalOf: undefined }) as unknown as ObjectSchema<S>
  }

  extend<E extends ObjectShape>(shape: E): ObjectSchema<Omit<S, keyof E> & E> {
    return new ObjectSchemaImpl({ ...this.shape, ...shape } as Omit<S, keyof E> & E, { ...this.config, optionalOf: undefined }) as unknown as ObjectSchema<
      Omit<S, keyof E> & E
    >
  }

  pick<K extends keyof S & string>(...keys: readonly K[]): ObjectSchema<Pick<S, K>> {
    const picked = fresh() as Record<string, StandardSchemaV1>
    for (const key of keys) {
      const field = this.shape[key]
      if (field !== undefined) picked[key] = field
    }
    return new ObjectSchemaImpl(picked as Pick<S, K>, { ...this.config, optionalOf: undefined }) as unknown as ObjectSchema<Pick<S, K>>
  }

  omit<K extends keyof S & string>(...keys: readonly K[]): ObjectSchema<Omit<S, K>> {
    const omitted = fresh() as Record<string, StandardSchemaV1>
    for (const key of safeKeys(this.shape)) {
      const field = this.shape[key]
      if (field !== undefined && !keys.includes(key as K)) omitted[key] = field
    }
    return new ObjectSchemaImpl(omitted as Omit<S, K>, { ...this.config, optionalOf: undefined }) as unknown as ObjectSchema<Omit<S, K>>
  }

  partial(): ObjectSchema<{ [K in keyof S]: Schema<InferInput<S[K]> | undefined, Infer<S[K]> | undefined> }> {
    const partial = fresh() as Record<string, StandardSchemaV1>
    for (const key of safeKeys(this.shape)) {
      const field = this.shape[key]
      if (field === undefined) continue
      // A foreign Standard Schema has no `optional`; keep it as-is rather than drop the field.
      partial[key] = field instanceof BaseSchema ? field.optional() : field
    }
    return new ObjectSchemaImpl(partial, { ...this.config, optionalOf: undefined }) as unknown as ObjectSchema<{
      [K in keyof S]: Schema<InferInput<S[K]> | undefined, Infer<S[K]> | undefined>
    }>
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Union / record / literal / enum / unknown
// ─────────────────────────────────────────────────────────────────────────────

function unionKernel(members: readonly StandardSchemaV1[]): Kernel {
  return (value, path, issues) => {
    for (const member of members) {
      const attempt: SchemaIssue[] = []
      const result = runChild(member, value, path, attempt)
      if (result !== INVALID && attempt.length === 0) return result
    }
    // A union has no useful per-member diagnosis for the caller, so it reports one issue here.
    issues.push({ message: 'No union member matched', path })
    return INVALID
  }
}

function recordKernel(keySchema: StandardSchemaV1 | undefined, valueSchema: StandardSchemaV1): Kernel {
  return (value, path, issues) => {
    if (!isPlainObject(value)) {
      issues.push({ message: 'Expected object', path })
      return INVALID
    }
    const output = fresh()
    for (const rawKey of safeKeys(value)) {
      const entryPath = [...path, rawKey]
      let targetKey = rawKey
      let keyValid = true
      if (keySchema !== undefined) {
        const parsedKey = runChild(keySchema, rawKey, entryPath, issues)
        if (parsedKey === INVALID) keyValid = false
        else targetKey = String(parsedKey)
      }
      const parsedValue = runChild(valueSchema, own(value, rawKey), entryPath, issues)
      if (keyValid && parsedValue !== INVALID && !UNSAFE_KEYS.has(targetKey)) {
        output[targetKey] = parsedValue
      }
    }
    return output
  }
}

/** Record schema validating values and optional keys. */
class RecordSchemaImpl<Input = Record<string, unknown>, Output = Input> extends BaseSchema<Input, Output> {
  readonly keySchema: StandardSchemaV1 | undefined
  readonly valueSchema: StandardSchemaV1

  constructor(keySchema: StandardSchemaV1 | undefined, valueSchema: StandardSchemaV1, config: SchemaConfig) {
    super('record', recordKernel(keySchema, valueSchema), config)
    this.keySchema = keySchema
    this.valueSchema = valueSchema
  }
}

/** Runs `fn` on the raw input (including `undefined` unless outer `.optional()`/`.default()` applies) before `inner`. */
class PreprocessSchemaImpl<Inner extends StandardSchemaV1> extends BaseSchema<unknown, Infer<Inner>> {
  readonly inner: Inner

  constructor(fn: (value: unknown) => unknown, inner: Inner, config: SchemaConfig) {
    super('preprocess', (value, path, issues) => runChild(inner, fn(value), path, issues), config)
    this.inner = inner
  }

  override validateNode(value: unknown, path: readonly PropertyKey[], issues: SchemaIssue[]): unknown {
    let input = value
    if (input === undefined) {
      if (this.config.getDefault !== undefined) input = this.config.getDefault()
      else if (this.config.optional) return undefined
    }
    if (input === null && this.config.nullable) return null
    for (const preprocess of this.config.preprocess) input = preprocess(input)

    const before = issues.length
    const output = this.kernel(input, path, issues, this.config)
    if (output === INVALID) return INVALID
    for (const check of this.config.checks) {
      const message = check(output)
      if (message !== null) issues.push({ message, path })
    }
    if (issues.length > before) return INVALID

    let result: unknown = output
    for (const transform of this.config.transforms) result = transform(result)
    return result
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Dates
// ─────────────────────────────────────────────────────────────────────────────

/** `YYYY-MM-DD` shape; the calendar check is left to `Temporal.PlainDate.from`. */
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** `dateOnly` schema; a `PlainDate` default is stored as its text, because defaults run before the kernel. */
class DateOnlySchemaImpl extends BaseSchema<string, Temporal.PlainDate> {
  override default(
    value: Temporal.PlainDate | (() => Temporal.PlainDate),
  ): Schema<string | undefined, Temporal.PlainDate> {
    const next = typeof value === 'function' ? value : () => value
    return this.with({ getDefault: () => next().toString(), optionalOf: undefined })
  }
}

function dateOnlyNode(message: string): BaseSchema<string, Temporal.PlainDate> {
  return new DateOnlySchemaImpl(
    'dateOnly',
    (value, path, issues) => {
      if (typeof value === 'string' && DATE_ONLY_PATTERN.test(value)) {
        try {
          return Temporal.PlainDate.from(value, { overflow: 'reject' })
        } catch {
          // Not a real calendar date (e.g. 2026-02-31): reported below, never clamped.
        }
      }
      issues.push({ message, path })
      return INVALID
    },
    { ...baseConfig(), jsonSchema: { type: 'string', format: 'date' } },
  )
}

/** `dateRange` schema; handles `defaultDays` on `undefined` or `{}` without baking a static default into JSON Schema. */
class DateRangeSchemaImpl extends BaseSchema<{ from: string; to: string }, { from: Temporal.PlainDate; to: Temporal.PlainDate }> {
  readonly hasDefault: boolean

  constructor(hasDefault: boolean, kernel: Kernel, config: SchemaConfig) {
    super('dateRange', kernel, config)
    this.hasDefault = hasDefault
  }

  override validateNode(value: unknown, path: readonly PropertyKey[], issues: SchemaIssue[]): unknown {
    let input = value
    if (input === undefined) {
      if (this.config.getDefault !== undefined) input = this.config.getDefault()
      else if (this.config.optional) return undefined
      else if (!this.hasDefault) {
        issues.push({ message: 'Required', path })
        return INVALID
      }
    }
    if (input === null && this.config.nullable) return null
    for (const preprocess of this.config.preprocess) input = preprocess(input)

    const before = issues.length
    const output = this.kernel(input, path, issues, this.config)
    if (output === INVALID) return INVALID
    for (const check of this.config.checks) {
      const message = check(output)
      if (message !== null) issues.push({ message, path })
    }
    if (issues.length > before) return INVALID

    let result: unknown = output
    for (const transform of this.config.transforms) result = transform(result)
    return result
  }
}

function dateRangeNode(
  options: DateRangeOptions | undefined,
  message: string,
): BaseSchema<{ from: string; to: string }, { from: Temporal.PlainDate; to: Temporal.PlainDate }> {
  const maxDays = options?.maxDays
  if (maxDays !== undefined && !(Number.isInteger(maxDays) && maxDays > 0)) {
    throw new RangeError(`dateRange: maxDays must be a positive integer, got ${String(maxDays)}`)
  }
  const defaultDays = options?.defaultDays
  if (defaultDays !== undefined && !(Number.isInteger(defaultDays) && defaultDays > 0)) {
    throw new RangeError(`dateRange: defaultDays must be a positive integer, got ${String(defaultDays)}`)
  }
  if (maxDays !== undefined && defaultDays !== undefined && defaultDays > maxDays) {
    throw new RangeError(`dateRange: defaultDays (${defaultDays}) must not exceed maxDays (${maxDays})`)
  }
  const resolveToday = (): Temporal.PlainDate => {
    const todayOpt = options?.today
    if (todayOpt === undefined) return Temporal.Now.plainDateISO('UTC')
    return typeof todayOpt === 'function' ? todayOpt() : todayOpt
  }
  const day = dateOnlyNode(message)
  return new DateRangeSchemaImpl(
    defaultDays !== undefined,
    (value, path, issues) => {
      if (value === undefined && defaultDays !== undefined) {
        const end = resolveToday()
        const start = end.subtract({ days: defaultDays - 1 })
        const output = fresh()
        output.from = start
        output.to = end
        return output
      }
      if (!isPlainObject(value)) {
        issues.push({ message: 'Expected object', path })
        return INVALID
      }
      const rawFrom = own(value, 'from')
      const rawTo = own(value, 'to')
      if (rawFrom === undefined && rawTo === undefined && defaultDays !== undefined) {
        const end = resolveToday()
        const start = end.subtract({ days: defaultDays - 1 })
        const output = fresh()
        output.from = start
        output.to = end
        return output
      }
      const from = runChild(day, rawFrom, [...path, 'from'], issues)
      const to = runChild(day, rawTo, [...path, 'to'], issues)
      if (from === INVALID || to === INVALID) return INVALID
      const start = from as Temporal.PlainDate
      const end = to as Temporal.PlainDate
      if (Temporal.PlainDate.compare(start, end) > 0) {
        issues.push({ message: 'Must not be after "to"', path: [...path, 'from'] })
        return INVALID
      }
      if (maxDays !== undefined) {
        // Inclusive span: both ends count.
        const span = start.until(end, { largestUnit: 'days' }).days + 1
        if (span > maxDays) {
          issues.push({ message: `Must span at most ${maxDays} days`, path: [...path, 'to'] })
          return INVALID
        }
      }
      const output = fresh()
      output.from = start
      output.to = end
      return output
    },
    {
      ...baseConfig(),
      jsonSchema: {
        type: 'object',
        properties: { from: { type: 'string', format: 'date' }, to: { type: 'string', format: 'date' } },
        ...(defaultDays === undefined ? { required: ['from', 'to'] } : {}),
      },
    },
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Builder
// ─────────────────────────────────────────────────────────────────────────────

/** Every factory of the locked `SchemaBuilder` contract; all return immutable schemas. */
export const schema: SchemaBuilder = {
  string: (message?: string): StringSchema =>
    new StringSchemaImpl('string', (value, path, issues) => {
      if (typeof value !== 'string') {
        issues.push({ message: message ?? 'Expected string', path })
        return INVALID
      }
      return value
    }, baseConfig()),

  number: (message?: string): NumberSchema =>
    new NumberSchemaImpl('number', numberKernel(false, message ?? 'Expected number'), baseConfig()),

  coerceNumber: (message?: string): NumberSchema =>
    new NumberSchemaImpl('number', numberKernel(true, message ?? 'Expected number'), baseConfig()),

  boolean: (message?: string): Schema<boolean, boolean> =>
    new BaseSchema<boolean, boolean>('boolean', booleanKernel(message ?? 'Expected boolean', false), baseConfig()),

  coerceBoolean: (message?: string): Schema<boolean | string, boolean> =>
    new BaseSchema<boolean | string, boolean>('boolean', booleanKernel(message ?? 'Expected boolean', true), baseConfig()),

  literal<const V extends string | number | boolean | null>(value: V, message?: string): Schema<V, V> {
    return new BaseSchema<V, V>('literal', (input, path, issues) => {
      if (Object.is(input, value)) return input
      issues.push({ message: message ?? `Expected ${JSON.stringify(value)}`, path })
      return INVALID
    }, { ...baseConfig(), jsonSchema: { const: value } })
  },

  enum<const V extends readonly [string, ...string[]]>(values: V, message?: string): Schema<V[number], V[number]> {
    return new BaseSchema<V[number], V[number]>('enum', (input, path, issues) => {
      if (typeof input === 'string' && (values as readonly string[]).includes(input)) return input as V[number]
      issues.push({ message: message ?? `Expected one of: ${values.join(', ')}`, path })
      return INVALID
    }, { ...baseConfig(), jsonSchema: { enum: [...values] } })
  },

  array<Item extends StandardSchemaV1>(item: Item, _message?: string): ArraySchema<Item> {
    return new ArraySchemaImpl(item, baseConfig()) as unknown as ArraySchema<Item>
  },

  object<S extends ObjectShape>(shape: S, _message?: string): ObjectSchema<S> {
    return new ObjectSchemaImpl(shape, baseConfig()) as unknown as ObjectSchema<S>
  },

  union<const M extends readonly [StandardSchemaV1, StandardSchemaV1, ...StandardSchemaV1[]]>(
    members: M,
  ): Schema<InferInput<M[number]>, Infer<M[number]>> {
    return Object.assign(new BaseSchema<InferInput<M[number]>, Infer<M[number]>>('union', unionKernel(members), baseConfig()), { members })
  },

  record: ((first: StandardSchemaV1, second?: StandardSchemaV1) =>
    second === undefined
      ? new RecordSchemaImpl(undefined, first, baseConfig())
      : new RecordSchemaImpl(first, second, baseConfig())) as SchemaBuilder['record'],

  preprocess<Inner extends StandardSchemaV1>(fn: (value: unknown) => unknown, inner: Inner): Schema<unknown, Infer<Inner>> {
    return new PreprocessSchemaImpl(fn, inner, baseConfig())
  },

  dateOnly: (message?: string): DateOnlySchema => dateOnlyNode(message ?? 'Expected date (YYYY-MM-DD)'),

  dateRange: ((options?: DateRangeOptions, message?: string) =>
    dateRangeNode(options, message ?? 'Expected date (YYYY-MM-DD)')) as SchemaBuilder['dateRange'],

  unknown(): Schema<unknown, unknown> {
    return new BaseSchema<unknown, unknown>('unknown', (value) => value, baseConfig())
  },
}
