export type FieldKind = 'string' | 'int' | 'number' | 'boolean' | 'date' | 'array'

export interface FieldMeta {
  readonly kind: FieldKind
  readonly optional: boolean
  readonly unique: boolean
  readonly autoCreate: boolean
  readonly autoUpdate: boolean
  readonly item?: FieldMeta
}

/**
 * A typed field builder. `T` is the value type, `O` marks optional fields and
 * `A` marks fields filled automatically (so they are not required on create).
 */
export interface Field<T, O extends boolean = false, A extends boolean = false> {
  readonly meta: FieldMeta
  /** Phantom type carrier; never set at runtime. */
  readonly _type?: T
  readonly _optional?: O
  readonly _auto?: A
  optional(): Field<T, true, A>
  unique(): Field<T, O, A>
  autoCreate(): Field<T, O, true>
  autoUpdate(): Field<T, O, true>
}

// biome-ignore lint/suspicious/noExplicitAny: variance-erasing alias for schema maps
export type AnyField = Field<any, boolean, boolean>

export type Schema = Record<string, AnyField>

type OptionalKeys<S extends Schema> = {
  [K in keyof S]: S[K] extends Field<unknown, infer O, boolean> ? (O extends true ? K : never) : never
}[keyof S]

type AutoKeys<S extends Schema> = {
  [K in keyof S]: S[K] extends Field<unknown, boolean, infer A> ? (A extends true ? K : never) : never
}[keyof S]

type ValueOf<F> = F extends Field<infer T, boolean, boolean> ? T : never

/** A value comparable to a field; an array field also matches a single element. */
type Matchable<T> = T extends readonly (infer I)[] ? T | I : T

type Flatten<T> = { [K in keyof T]: T[K] }

/** The stored document as returned by the API (`id` is the ObjectId hex string). */
export type DocumentOf<S extends Schema> = Flatten<
  { id: string } & { [K in Exclude<keyof S, OptionalKeys<S>>]: ValueOf<S[K]> } & {
    [K in OptionalKeys<S>]?: ValueOf<S[K]> | undefined
  }
>

/** Input accepted by `create`: auto and optional fields may be omitted. */
export type CreateInput<S extends Schema> = Flatten<
  { [K in Exclude<keyof S, OptionalKeys<S> | AutoKeys<S>>]: ValueOf<S[K]> } & {
    [K in Exclude<OptionalKeys<S> | AutoKeys<S>, never> & keyof S]?: ValueOf<S[K]> | undefined
  }
>

/** Input accepted by `update`: every field optional. */
export type UpdateInput<S extends Schema> = { [K in keyof S]?: ValueOf<S[K]> | null }

export type WhereOperator = '=' | '!=' | '>' | '>=' | '<' | '<=' | 'in' | 'not in'

export type OrderDirection = 'asc' | 'desc'

export interface Page<T> {
  readonly data: readonly T[]
  readonly total: number
  readonly page: number
  readonly perPage: number
  readonly lastPage: number
}

/** Opaque handle passed to `transaction()` callbacks. */
export interface MongoSession {
  readonly handle: unknown
}

export interface ModelOptions {
  readonly session?: MongoSession | undefined
}

export interface QueryBuilder<S extends Schema> {
  where<K extends keyof S & string>(field: K, value: Matchable<ValueOf<S[K]>>): QueryBuilder<S>
  where<K extends keyof S & string>(
    field: K,
    operator: WhereOperator,
    value: Matchable<ValueOf<S[K]>> | readonly Matchable<ValueOf<S[K]>>[],
  ): QueryBuilder<S>
  orderBy(field: (keyof S & string) | 'id', direction?: OrderDirection): QueryBuilder<S>
  limit(count: number): QueryBuilder<S>
  offset(count: number): QueryBuilder<S>
  withSession(session: MongoSession): QueryBuilder<S>
  get(): Promise<DocumentOf<S>[]>
  first(): Promise<DocumentOf<S> | null>
  count(): Promise<number>
  paginate(page?: number, perPage?: number): Promise<Page<DocumentOf<S>>>
  update(data: UpdateInput<S>): Promise<number>
  delete(): Promise<number>
}

export interface Model<S extends Schema> {
  readonly name: string
  readonly schema: S
  create(data: CreateInput<S>, options?: ModelOptions): Promise<DocumentOf<S>>
  find(id: string, options?: ModelOptions): Promise<DocumentOf<S> | null>
  findOrFail(id: string, options?: ModelOptions): Promise<DocumentOf<S>>
  query(options?: ModelOptions): QueryBuilder<S>
  update(id: string, data: UpdateInput<S>, options?: ModelOptions): Promise<DocumentOf<S>>
  delete(id: string, options?: ModelOptions): Promise<boolean>
  count(options?: ModelOptions): Promise<number>
  /** Creates declared unique indexes; safe to call repeatedly. */
  syncIndexes(): Promise<string[]>
}

export interface ModelDefinition<S extends Schema> {
  readonly name: string
  readonly schema: S
  bind(manager: MongoManager): Model<S>
}

export interface MongoConfig {
  readonly url: string
  readonly database: string
  readonly serverSelectionTimeoutMs?: number
}

export interface MongoManager {
  connect(): Promise<void>
  close(): Promise<void>
  model<S extends Schema>(definition: ModelDefinition<S>): Model<S>
  transaction<T>(callback: (session: MongoSession) => Promise<T>): Promise<T>
  /** Underlying driver client once connected (typed `unknown` to keep the driver lazy). */
  readonly client: unknown
}
