/**
 * Locked public contracts of `@factoria-js/validator`.
 * Every schema is a Standard Schema v1 (`vendor: 'factoria'`), so `@factoria-js/http` treats it
 * exactly like Zod, Valibot or ArkType.
 */
import type { StandardSchemaV1 } from '@factoria-js/core'

/** A schema producing `Output` from `Input`. Immutable: every modifier returns a new schema. */
export interface Schema<Input = unknown, Output = Input> extends StandardSchemaV1<Input, Output> {
  readonly kind: string
  /** Accepts `undefined`; the key may be absent in objects. */
  optional(): Schema<Input | undefined, Output | undefined>
  /** Accepts `null`. */
  nullable(): Schema<Input | null, Output | null>
  /** Uses `value` when the input is `undefined`; the key may be absent in objects. */
  default(value: Exclude<Output, undefined> | (() => Exclude<Output, undefined>)): Schema<Input | undefined, Exclude<Output, undefined>>
  /** Attaches a human-readable description, emitted as `description` by `toJsonSchema()`. */
  describe(text: string): this
  /** Custom check after the built-in ones. */
  refine(check: (value: Output) => boolean, message: string): Schema<Input, Output>
  /** Maps the validated value. */
  transform<Next>(fn: (value: Output) => Next): Schema<Input, Next>
  /** Synchronous parse; throws `ValidationError` with every issue. */
  parse(value: unknown): Output
  /** Synchronous, never throws. */
  safeParse(value: unknown): StandardSchemaV1.Result<Output>
}

export type Infer<S extends StandardSchemaV1> = StandardSchemaV1.InferOutput<S>
export type InferInput<S extends StandardSchemaV1> = StandardSchemaV1.InferInput<S>

export interface StringSchema<Output extends string = string> extends Schema<string, Output> {
  min(length: number, message?: string): StringSchema<Output>
  max(length: number, message?: string): StringSchema<Output>
  length(length: number, message?: string): StringSchema<Output>
  /** Practical address check: one `@`, no spaces, a dot in the domain, ≤ 254 chars. */
  email(message?: string): StringSchema<Output>
  /** Absolute `http:` or `https:` URL. */
  url(message?: string): StringSchema<Output>
  uuid(message?: string): StringSchema<Output>
  /** Regex is allowed here (input validation), never in route patterns. */
  regex(pattern: RegExp, message?: string): StringSchema<Output>
  /** Strips leading and trailing whitespace before checks. */
  trim(): StringSchema<Output>
  toLowerCase(): StringSchema<Output>
}

/** `YYYY-MM-DD` that is a real calendar date (`2026-02-31` is refused, never clamped); outputs a `Temporal.PlainDate`. */
export type DateOnlySchema = Schema<string, Temporal.PlainDate>

/** Options of `schema.dateRange()`. */
export interface DateRangeOptions {
  /** Largest allowed inclusive span in days, both ends counted; must be a positive integer. */
  readonly maxDays?: number
  /**
   * When both `from` and `to` are absent (or input is `undefined`), default to the last `defaultDays`
   * days ending today (`from = today - (defaultDays - 1)`, `to = today`). Uses the UTC calendar date
   * (`Temporal.Now.plainDateISO('UTC')`) unless `today` is given. Must be a positive integer.
   */
  readonly defaultDays?: number
  /** Overrides "today" for `defaultDays` (primarily for deterministic tests). */
  readonly today?: Temporal.PlainDate | (() => Temporal.PlainDate)
}

/** A `{ from, to }` pair of `dateOnly` dates with `from` not after `to`. */
export type DateRangeSchema = Schema<{ from: string; to: string }, { from: Temporal.PlainDate; to: Temporal.PlainDate }>

export interface NumberSchema extends Schema<number, number> {
  min(value: number, message?: string): NumberSchema
  max(value: number, message?: string): NumberSchema
  int(message?: string): NumberSchema
  positive(message?: string): NumberSchema
}

export interface ArraySchema<Item extends StandardSchemaV1> extends Schema<InferInput<Item>[], Infer<Item>[]> {
  min(length: number, message?: string): ArraySchema<Item>
  max(length: number, message?: string): ArraySchema<Item>
}

export type ObjectShape = Readonly<Record<string, StandardSchemaV1>>

type OptionalInputKeys<S extends ObjectShape> = { [K in keyof S]: undefined extends InferInput<S[K]> ? K : never }[keyof S]
type OptionalOutputKeys<S extends ObjectShape> = { [K in keyof S]: undefined extends Infer<S[K]> ? K : never }[keyof S]
type Simplify<T> = { [K in keyof T]: T[K] } & {}

export type ObjectInput<S extends ObjectShape> = Simplify<
  { [K in Exclude<keyof S, OptionalInputKeys<S>>]: InferInput<S[K]> } & { [K in OptionalInputKeys<S>]?: InferInput<S[K]> }
>
export type ObjectOutput<S extends ObjectShape> = Simplify<
  { [K in Exclude<keyof S, OptionalOutputKeys<S>>]: Infer<S[K]> } & { [K in OptionalOutputKeys<S>]?: Infer<S[K]> }
>

export type UnknownKeys = 'strip' | 'strict' | 'passthrough'

export interface ObjectSchema<S extends ObjectShape> extends Schema<ObjectInput<S>, ObjectOutput<S>> {
  readonly shape: S
  /** Default: unknown keys are removed from the output (used by response schemas). */
  strip(): ObjectSchema<S>
  /** Unknown keys are an issue. */
  strict(): ObjectSchema<S>
  /** Unknown keys are copied, except `__proto__`, `constructor`, `prototype`. */
  passthrough(): ObjectSchema<S>
  extend<E extends ObjectShape>(shape: E): ObjectSchema<Omit<S, keyof E> & E>
  pick<K extends keyof S & string>(...keys: readonly K[]): ObjectSchema<Pick<S, K>>
  omit<K extends keyof S & string>(...keys: readonly K[]): ObjectSchema<Omit<S, K>>
  partial(): ObjectSchema<{ [K in keyof S]: Schema<InferInput<S[K]> | undefined, Infer<S[K]> | undefined> }>
}

export interface SchemaBuilder {
  string(message?: string): StringSchema
  number(message?: string): NumberSchema
  /** Accepts numbers and numeric strings (query and params); output is a number. */
  coerceNumber(message?: string): NumberSchema
  boolean(message?: string): Schema<boolean, boolean>
  /** Accepts booleans and `'true' | 'false' | '1' | '0'`. */
  coerceBoolean(message?: string): Schema<boolean | string, boolean>
  literal<const V extends string | number | boolean | null>(value: V, message?: string): Schema<V, V>
  enum<const V extends readonly [string, ...string[]]>(values: V, message?: string): Schema<V[number], V[number]>
  array<Item extends StandardSchemaV1>(item: Item, message?: string): ArraySchema<Item>
  object<S extends ObjectShape>(shape: S, message?: string): ObjectSchema<S>
  /** First matching member wins. */
  union<const M extends readonly [StandardSchemaV1, StandardSchemaV1, ...StandardSchemaV1[]]>(members: M): Schema<InferInput<M[number]>, Infer<M[number]>>
  record<V extends StandardSchemaV1>(value: V): Schema<Record<string, InferInput<V>>, Record<string, Infer<V>>>
  /** Validates both object keys and values against schemas. */
  record<K extends StandardSchemaV1<string, string>, V extends StandardSchemaV1>(
    key: K,
    value: V,
  ): Schema<Record<InferInput<K>, InferInput<V>>, Record<Infer<K>, Infer<V>>>
  /** Runs `fn` on the raw input before passing the result to `inner`. */
  preprocess<Inner extends StandardSchemaV1>(fn: (value: unknown) => unknown, inner: Inner): Schema<unknown, Infer<Inner>>
  /** `YYYY-MM-DD` that is a real calendar date (`2026-02-31` is refused, never clamped); outputs a `Temporal.PlainDate`. */
  dateOnly(message?: string): DateOnlySchema
  /**
   * Object with `from` and `to`, each a `dateOnly`; `from` must not be after `to`. `maxDays` caps the inclusive span.
   * When `defaultDays` is set and both ends are absent, defaults to the last `defaultDays` UTC days ending today.
   * `message` applies to an invalid date. Throws `RangeError` when `maxDays` or `defaultDays` is not a positive integer,
   * or when `defaultDays` exceeds `maxDays`.
   */
  dateRange(
    options: DateRangeOptions & { readonly defaultDays: number },
    message?: string,
  ): Schema<{ from?: string | undefined; to?: string | undefined } | undefined, { from: Temporal.PlainDate; to: Temporal.PlainDate }>
  dateRange(options?: DateRangeOptions, message?: string): DateRangeSchema
  unknown(): Schema<unknown, unknown>
}

/** Options accepted by `toJsonSchema()`. */
export interface ToJsonSchemaOptions {
  /** Map from schema instance to component name; matching schemas emit `$ref` instead of inlining. */
  readonly definitions?: ReadonlyMap<StandardSchemaV1, string>
  /** Prefix prepended to definition names when forming `$ref`. Default `'#/components/schemas/'`. */
  readonly refPrefix?: string
  /** Emit the root schema inline even when it is present in `definitions`. Default `false`. */
  readonly inlineRoot?: boolean
}

export interface ValidationIssueOut {
  readonly message: string
  /** Property keys from the root. */
  readonly path: readonly PropertyKey[]
}
