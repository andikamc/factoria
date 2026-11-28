import type { StandardSchemaV1 } from '@factoria-js/core'

/**
 * Public types of `@factoria-js/dto`: typed data objects built from Standard Schemas.
 * Locked once written: change them only with an ADR.
 */

/** The fields of a data class: each one a Standard Schema (a `@factoria-js/validator` schema, or another data class). */
export type DataShape = Readonly<Record<string, StandardSchemaV1>>

type OptionalKeys<S extends DataShape> = { [K in keyof S]: undefined extends StandardSchemaV1.InferOutput<S[K]> ? K : never }[keyof S]
type Simplify<T> = { [K in keyof T]: T[K] } & {}

/** The validated, frozen value of a data class with `shape`: optional fields (that accept `undefined`) may be absent. */
export type DataValue<S extends DataShape> = Simplify<
  { readonly [K in Exclude<keyof S, OptionalKeys<S>>]: StandardSchemaV1.InferOutput<S[K]> } & {
    readonly [K in OptionalKeys<S>]?: StandardSchemaV1.InferOutput<S[K]>
  }
>

/** The value type of a data class: `type User = DataOf<typeof UserData>`. */
export type DataOf<D extends StandardSchemaV1> = StandardSchemaV1.InferOutput<D>

/** How input keys are found for a field. */
export type NameMapping = 'snake_case' | Readonly<Record<string, string>>

/** Options of {@link defineData}. */
export interface DataOptions<S extends DataShape> {
  /**
   * Where to read each field in the input. `'snake_case'` reads `fullName` from `full_name` (and falls back to
   * `fullName`); a record maps field names to input keys. Output always uses the field names.
   */
  readonly mapInput?: NameMapping
  /** Fields left out of `toJSON()`, e.g. `['password']`. They are still validated and kept on the value. */
  readonly hidden?: readonly (keyof S & string)[]
}

/** The result of {@link DataClass.safeFrom}. */
export type DataResult<V> =
  | { readonly ok: true; readonly value: V }
  | { readonly ok: false; readonly issues: readonly { readonly pointer: string; readonly detail: string }[] }

/**
 * A data class made by {@link defineData}. It is a Standard Schema, so it can be a route `body`, `query` or
 * `response` schema directly and `ctx.body` is typed as its value.
 */
export interface DataClass<S extends DataShape> extends StandardSchemaV1<unknown, DataValue<S>> {
  /** Name used by {@link toTypeScript} and in error messages. */
  readonly name: string
  /** The fields as declared. */
  readonly shape: S
  /** Fields left out of `toJSON()`. */
  readonly hidden: readonly string[]
  /**
   * Validates `input` (a request body, a plain object, or an ORM model instance) and returns a frozen value.
   * Only the declared fields are read, with plain property access. Throws FCT_E042 (422) with every issue.
   */
  from(input: unknown): DataValue<S>
  /** Like {@link DataClass.from}, but returns the issues instead of throwing. */
  safeFrom(input: unknown): DataResult<DataValue<S>>
  /** Validates an array of inputs; issue pointers start with the index (`#/2/email`). */
  collection(inputs: unknown): readonly DataValue<S>[]
  /**
   * The JSON-safe form of a value: hidden fields removed, nested data classes transformed with their own rules,
   * `Date` and Temporal values as ISO strings. Use it to return a value from a handler.
   */
  toJSON(value: DataValue<S>): Record<string, unknown>
  /** A data class with every field optional, for `PATCH` bodies. Hidden fields and mapping carry over. */
  partial(name?: string): DataClass<{ [K in keyof S]: StandardSchemaV1<unknown, StandardSchemaV1.InferOutput<S[K]> | undefined> }>
}
