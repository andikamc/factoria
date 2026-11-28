/**
 * Immutable schema engine shared by every builder of `@factoria-js/validator`.
 *
 * A schema is a `kind`, a type kernel and an ordered config (default, preprocessors, checks,
 * transforms). Every modifier returns a copy, so schemas can be shared and reused safely.
 */
import type { StandardSchemaV1 } from '@factoria-js/core'
import type { Schema, UnknownKeys, ValidationIssueOut } from './contracts.ts'

/** An issue raised while validating, before it reaches the Standard Schema result. */
export interface SchemaIssue {
  readonly message: string
  readonly path: readonly PropertyKey[]
}

/** Returned by a kernel when the node's own type does not match its input. */
export const INVALID: unique symbol = Symbol('factoria.validator.invalid')

export type Invalid = typeof INVALID

/** Returns an English message when `value` fails the check, or `null` when it passes. */
export type Check = (value: unknown) => string | null

/** Maps a validated value; runs only when the node has no issues at or below it. */
export type Transform = (value: unknown) => unknown

/** Rewrites the input before the type kernel runs (`trim`, `toLowerCase`). */
export type Preprocess = (value: unknown) => unknown

/** Validates a single node's type and children, appending issues under `path`. */
export type Kernel = (
  value: unknown,
  path: readonly PropertyKey[],
  issues: SchemaIssue[],
  config: SchemaConfig,
) => unknown

/** Immutable modifier state carried by every schema. */
export interface SchemaConfig {
  readonly optional: boolean
  readonly nullable: boolean
  readonly getDefault: (() => unknown) | undefined
  readonly preprocess: readonly Preprocess[]
  readonly checks: readonly Check[]
  readonly transforms: readonly Transform[]
  /** Only meaningful for object schemas. */
  readonly unknownKeys: UnknownKeys
  /** Describes the checks as JSON Schema keywords (`minLength`, `format`, `enum` …), for `toJsonSchema()`. */
  readonly jsonSchema: Readonly<Record<string, unknown>>
  /** Base schema wrapped by `.optional()` when no other modifiers changed its JSON Schema. */
  readonly optionalOf?: StandardSchemaV1 | undefined
}

/** Fresh modifier state; every schema starts here. */
export function baseConfig(): SchemaConfig {
  return {
    optional: false,
    nullable: false,
    getDefault: undefined,
    preprocess: [],
    checks: [],
    transforms: [],
    unknownKeys: 'strip',
    jsonSchema: {},
    optionalOf: undefined,
  }
}

/** Renders a path the way a human reads it: `address.zip`, `items[0]`, `(root)`. */
export function formatPath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return '(root)'
  let out = ''
  for (const segment of path) {
    if (typeof segment === 'number') out += `[${segment}]`
    else out = out === '' ? String(segment) : `${out}.${String(segment)}`
  }
  return out
}

function normalizePath(
  path: ReadonlyArray<PropertyKey | StandardSchemaV1.PathSegment> | undefined,
): PropertyKey[] {
  if (path === undefined) return []
  return path.map((segment) =>
    typeof segment === 'object' && segment !== null ? segment.key : segment,
  )
}

/** Thrown by `parse`; carries every issue found, not only the first. */
export class ValidationError extends Error {
  readonly issues: readonly ValidationIssueOut[]

  constructor(issues: readonly SchemaIssue[]) {
    super(
      issues.length === 0
        ? 'Validation failed'
        : issues.map((issue) => `${formatPath(issue.path)}: ${issue.message}`).join('\n'),
    )
    this.name = 'ValidationError'
    this.issues = issues.map((issue) => ({ message: issue.message, path: [...issue.path] }))
  }
}

/**
 * Validates one schema as a child node, keeping every issue and its full path.
 * Schemas of this package are validated in-process so nested paths and issue collection work.
 */
export function runChild(
  schema: StandardSchemaV1,
  value: unknown,
  path: readonly PropertyKey[],
  issues: SchemaIssue[],
): unknown {
  if (schema instanceof BaseSchema) return schema.validateNode(value, path, issues)
  const result = schema['~standard'].validate(value)
  if (result instanceof Promise) {
    issues.push({ message: 'Asynchronous schemas are not supported', path })
    return INVALID
  }
  if (result.issues !== undefined) {
    for (const issue of result.issues) {
      issues.push({ message: issue.message, path: [...path, ...normalizePath(issue.path)] })
    }
    return INVALID
  }
  return result.value
}

/** Base implementation of `Schema`: immutable modifiers over a pluggable type kernel. */
export class BaseSchema<Input = unknown, Output = Input> implements Schema<Input, Output> {
  readonly kind: string
  protected readonly kernel: Kernel
  protected readonly config: SchemaConfig

  constructor(kind: string, kernel: Kernel, config: SchemaConfig) {
    this.kind = kind
    this.kernel = kernel
    this.config = config
  }

  /** Standard Schema v1 descriptor; `validate` is synchronous and never throws. */
  get '~standard'(): StandardSchemaV1.Props<Input, Output> {
    return {
      version: 1,
      vendor: 'factoria',
      validate: (value: unknown) => this.safeParse(value),
    }
  }

  optional(): Schema<Input | undefined, Output | undefined> {
    return this.with({
      optional: true,
      optionalOf: this.config.optionalOf ?? this,
    }) as unknown as Schema<Input | undefined, Output | undefined>
  }

  nullable(): Schema<Input | null, Output | null> {
    return this.with({ nullable: true, optionalOf: undefined }) as unknown as Schema<Input | null, Output | null>
  }

  default(
    value: Exclude<Output, undefined> | (() => Exclude<Output, undefined>),
  ): Schema<Input | undefined, Exclude<Output, undefined>> {
    const getDefault: () => unknown =
      typeof value === 'function' ? (value as () => unknown) : () => value
    return this.with({ getDefault, optionalOf: undefined }) as unknown as Schema<Input | undefined, Exclude<Output, undefined>>
  }

  describe(text: string): this {
    return this.with({
      jsonSchema: { ...this.config.jsonSchema, description: text },
      optionalOf: undefined,
    })
  }

  refine(check: (value: Output) => boolean, message: string): Schema<Input, Output> {
    return this.with({
      checks: [...this.config.checks, (value) => (check(value as Output) ? null : message)],
      optionalOf: undefined,
    })
  }

  transform<Next>(fn: (value: Output) => Next): Schema<Input, Next> {
    return this.with({
      transforms: [...this.config.transforms, (value) => fn(value as Output)],
      optionalOf: undefined,
    }) as unknown as Schema<Input, Next>
  }

  parse(value: unknown): Output {
    const issues: SchemaIssue[] = []
    const output = this.validateNode(value, [], issues)
    if (issues.length > 0) throw new ValidationError(issues)
    return output as Output
  }

  safeParse(value: unknown): StandardSchemaV1.Result<Output> {
    const issues: SchemaIssue[] = []
    const output = this.validateNode(value, [], issues)
    if (issues.length > 0) {
      return { issues: issues.map((issue) => ({ message: issue.message, path: [...issue.path] })) }
    }
    return { value: output as Output }
  }

  /** Validates into the shared issue list; `INVALID` means this node produced no value. */
  validateNode(value: unknown, path: readonly PropertyKey[], issues: SchemaIssue[]): unknown {
    let input = value
    if (input === undefined) {
      if (this.config.getDefault !== undefined) input = this.config.getDefault()
      else if (this.config.optional) return undefined
      else {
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

  /** Appends a check, leaving this schema untouched; `keywords` describe it in JSON Schema. */
  protected addCheck(check: Check, keywords: Readonly<Record<string, unknown>> = {}): this {
    return this.with({
      checks: [...this.config.checks, check],
      jsonSchema: { ...this.config.jsonSchema, ...keywords },
      optionalOf: undefined,
    })
  }

  /** Internal state read by `toJsonSchema()`. @internal */
  get '~config'(): SchemaConfig {
    return this.config
  }

  /** Appends an input rewriter that runs before the type kernel. */
  protected addPreprocess(preprocess: Preprocess): this {
    return this.with({ preprocess: [...this.config.preprocess, preprocess], optionalOf: undefined })
  }

  /** Copies this schema with a patched config, leaving the original untouched. */
  protected with(patch: Partial<SchemaConfig>): this {
    return Object.assign(Object.create(Object.getPrototypeOf(this)) as this, this, {
      config: { ...this.config, ...patch },
    })
  }
}
