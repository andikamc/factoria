import { FactoriaError } from '@factoria-js/core'
import type { ClientSession, Collection, Db, Filter, MongoClient, ObjectId } from 'mongodb'
import type {
  CreateInput,
  DocumentOf,
  FieldMeta,
  Model,
  ModelDefinition,
  ModelOptions,
  MongoConfig,
  MongoManager,
  MongoSession,
  OrderDirection,
  Page,
  QueryBuilder,
  Schema,
  UpdateInput,
  WhereOperator,
} from './contracts.ts'

type Driver = typeof import('mongodb')
type Raw = Record<string, unknown>

const OPERATORS: Record<WhereOperator, string> = {
  '=': '$eq',
  '!=': '$ne',
  '>': '$gt',
  '>=': '$gte',
  '<': '$lt',
  '<=': '$lte',
  in: '$in',
  'not in': '$nin',
}

const ID_PATTERN = /^[0-9a-f]{24}$/

function invalid(field: string, detail: string): FactoriaError {
  return new FactoriaError('FCT_E083', `Invalid value for "${field}".`, {
    issues: [{ pointer: `#/body/${field}`, detail }],
    meta: { field },
  })
}

/** Rejects keys that the server would read as operators or paths. */
function assertSafeKey(key: string): void {
  if (key.startsWith('$') || key.includes('.')) {
    throw new FactoriaError('FCT_E070', `Unsafe field name "${key}": keys starting with "$" or containing "." are refused.`)
  }
}

function checkValue(name: string, meta: FieldMeta, value: unknown): unknown {
  switch (meta.kind) {
    case 'string':
      if (typeof value !== 'string') throw invalid(name, 'must be a string')
      return value
    case 'int':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw invalid(name, 'must be an integer')
      return value
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(name, 'must be a finite number')
      return value
    case 'boolean':
      if (typeof value !== 'boolean') throw invalid(name, 'must be a boolean')
      return value
    case 'date':
      if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw invalid(name, 'must be a valid date')
      return value
    case 'array': {
      if (!Array.isArray(value) || meta.item === undefined) throw invalid(name, 'must be an array')
      const item = meta.item
      return value.map((entry) => checkValue(name, item, entry))
    }
  }
}

function assertPlain(data: unknown): asserts data is Raw {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new FactoriaError('FCT_E070', 'Document input must be a plain object.')
  }
}

function sessionOf(options: ModelOptions | undefined): ClientSession | undefined {
  return options?.session?.handle as ClientSession | undefined
}

class MongoManagerImpl implements MongoManager {
  readonly #config: MongoConfig
  #driver: Driver | undefined
  #client: MongoClient | undefined
  #db: Db | undefined

  constructor(config: MongoConfig) {
    this.#config = config
  }

  get client(): unknown {
    return this.#client
  }

  async connect(): Promise<void> {
    if (this.#client !== undefined) return
    try {
      const driver = await import('mongodb')
      const client = new driver.MongoClient(this.#config.url, {
        serverSelectionTimeoutMS: this.#config.serverSelectionTimeoutMs ?? 5000,
      })
      await client.connect()
      this.#driver = driver
      this.#client = client
      this.#db = client.db(this.#config.database)
    } catch (error) {
      throw new FactoriaError('FCT_E070', 'Could not connect to MongoDB.', { cause: error })
    }
  }

  async close(): Promise<void> {
    const client = this.#client
    this.#client = undefined
    this.#db = undefined
    if (client !== undefined) await client.close()
  }

  ready(): { db: Db; driver: Driver } {
    if (this.#db === undefined || this.#driver === undefined) {
      throw new FactoriaError('FCT_E070', 'MongoDB is not connected; call connect() first.')
    }
    return { db: this.#db, driver: this.#driver }
  }

  model<S extends Schema>(definition: ModelDefinition<S>): Model<S> {
    return definition.bind(this)
  }

  async transaction<T>(callback: (session: MongoSession) => Promise<T>): Promise<T> {
    await this.connect()
    const client = this.#client
    if (client === undefined) throw new FactoriaError('FCT_E070', 'MongoDB is not connected.')
    const session = client.startSession()
    try {
      return await session.withTransaction(() => callback({ handle: session }))
    } finally {
      await session.endSession()
    }
  }
}

export function createMongoManager(config: MongoConfig): MongoManager {
  return new MongoManagerImpl(config)
}

export function bindModel<S extends Schema>(manager: MongoManager, name: string, schema: S): Model<S> {
  const impl = manager as MongoManagerImpl
  for (const key of Object.keys(schema)) assertSafeKey(key)

  const collection = (): Collection<Raw> => impl.ready().db.collection<Raw>(name)
  const toId = (id: string): ObjectId => {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
      throw new FactoriaError('FCT_E073', `${name} not found.`, { meta: { id } })
    }
    return new (impl.ready().driver.ObjectId)(id)
  }
  const hydrate = (raw: Raw): DocumentOf<S> => {
    const { _id, ...rest } = raw
    return { id: String(_id), ...rest } as DocumentOf<S>
  }

  /** Validates input against the schema; unknown fields are refused. */
  const prepare = (data: unknown, mode: 'create' | 'update'): Raw => {
    assertPlain(data)
    const out: Raw = {}
    for (const [key, value] of Object.entries(data)) {
      assertSafeKey(key)
      const def = schema[key]
      if (def === undefined) throw invalid(key, 'is not a known field')
      if (value === undefined) continue
      if (value === null) {
        if (!def.meta.optional) throw invalid(key, 'is required')
        out[key] = null
        continue
      }
      out[key] = checkValue(key, def.meta, value)
    }
    const now = new Date()
    for (const [key, def] of Object.entries(schema)) {
      if (mode === 'create') {
        if (out[key] === undefined && def.meta.autoCreate) out[key] = now
        if (out[key] === undefined && def.meta.autoUpdate) out[key] = now
        if (out[key] === undefined && !def.meta.optional) throw invalid(key, 'is required')
      } else if (def.meta.autoUpdate && out[key] === undefined) {
        out[key] = now
      }
    }
    return out
  }

  const translate = (error: unknown): unknown => {
    const err = error as { code?: number; keyPattern?: Record<string, unknown> }
    if (err?.code === 11000) {
      const fields = Object.keys(err.keyPattern ?? {})
      return new FactoriaError('FCT_E083', 'A value must be unique.', {
        cause: error,
        issues: fields.map((f) => ({ pointer: `#/body/${f}`, detail: 'already taken' })),
        meta: { collection: name, fields },
      })
    }
    return error
  }

  const notFound = (id: string): FactoriaError => new FactoriaError('FCT_E073', `${name} not found.`, { meta: { id } })

  class Query implements QueryBuilder<S> {
    #filter: Raw[] = []
    #sort: Record<string, 1 | -1> = {}
    #limit = 0
    #skip = 0
    #session: ClientSession | undefined

    constructor(options?: ModelOptions) {
      this.#session = sessionOf(options)
    }

    where(fieldName: string, a: unknown, b?: unknown): this {
      assertSafeKey(fieldName)
      const operator = (arguments.length >= 3 ? a : '=') as WhereOperator
      const value = arguments.length >= 3 ? b : a
      const op = Object.hasOwn(OPERATORS, operator) ? OPERATORS[operator] : undefined
      if (op === undefined) throw new FactoriaError('FCT_E070', `Unknown operator "${String(operator)}".`)
      const isId = fieldName === 'id'
      const def = schema[fieldName]
      if (!isId && def === undefined) throw invalid(fieldName, 'is not a known field')
      const check = (v: unknown): unknown => {
        if (isId) return toId(v as string)
        return checkValue(fieldName, (def as NonNullable<typeof def>).meta, v)
      }
      const multi = operator === 'in' || operator === 'not in'
      if (multi && !Array.isArray(value)) throw invalid(fieldName, 'expects an array of values')
      // Arrays inside `=` on an array field are matched whole; scalars are validated per kind.
      const cmp = multi ? (value as unknown[]).map((entry) => (isId ? check(entry) : checkScalar(fieldName, entry))) : (value === null ? null : (isId ? check(value) : checkAny(fieldName, value)))
      this.#filter.push({ [isId ? '_id' : fieldName]: { [op]: cmp } })
      return this
    }

    orderBy(fieldName: string, direction: OrderDirection = 'asc'): this {
      assertSafeKey(fieldName)
      if (fieldName !== 'id' && schema[fieldName] === undefined) throw invalid(fieldName, 'is not a known field')
      this.#sort[fieldName === 'id' ? '_id' : fieldName] = direction === 'desc' ? -1 : 1
      return this
    }

    limit(count: number): this {
      if (!Number.isSafeInteger(count) || count < 0) throw new FactoriaError('FCT_E070', 'limit must be a non-negative integer.')
      this.#limit = count
      return this
    }

    offset(count: number): this {
      if (!Number.isSafeInteger(count) || count < 0) throw new FactoriaError('FCT_E070', 'offset must be a non-negative integer.')
      this.#skip = count
      return this
    }

    withSession(session: MongoSession): this {
      this.#session = session.handle as ClientSession
      return this
    }

    #where(): Filter<Raw> {
      return (this.#filter.length === 0 ? {} : { $and: this.#filter }) as Filter<Raw>
    }

    async get(): Promise<DocumentOf<S>[]> {
      const cursor = collection().find(this.#where(), { session: this.#session, sort: this.#sort, limit: this.#limit, skip: this.#skip })
      return (await cursor.toArray()).map(hydrate)
    }

    async first(): Promise<DocumentOf<S> | null> {
      const raw = await collection().findOne(this.#where(), { session: this.#session, sort: this.#sort, skip: this.#skip })
      return raw === null ? null : hydrate(raw)
    }

    count(): Promise<number> {
      return collection().countDocuments(this.#where(), { session: this.#session })
    }

    async paginate(page = 1, perPage = 15): Promise<Page<DocumentOf<S>>> {
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(perPage) || perPage < 1) {
        throw new FactoriaError('FCT_E070', 'page and perPage must be positive integers.')
      }
      const total = await this.count()
      const cursor = collection().find(this.#where(), { session: this.#session, sort: this.#sort, limit: perPage, skip: (page - 1) * perPage })
      const data = (await cursor.toArray()).map(hydrate)
      return { data, total, page, perPage, lastPage: Math.max(1, Math.ceil(total / perPage)) }
    }

    async update(data: UpdateInput<S>): Promise<number> {
      const set = prepare(data, 'update')
      try {
        const result = await collection().updateMany(this.#where(), { $set: set }, { session: this.#session })
        return result.modifiedCount
      } catch (error) {
        throw translate(error)
      }
    }

    async delete(): Promise<number> {
      const result = await collection().deleteMany(this.#where(), { session: this.#session })
      return result.deletedCount
    }
  }

  /** Validates a value for a field, allowing a scalar item when the field is an array. */
  function checkAny(fieldName: string, value: unknown): unknown {
    const meta = (schema[fieldName] as NonNullable<(typeof schema)[string]>).meta
    if (meta.kind === 'array' && !Array.isArray(value) && meta.item !== undefined) return checkValue(fieldName, meta.item, value)
    return checkValue(fieldName, meta, value)
  }
  function checkScalar(fieldName: string, value: unknown): unknown {
    const meta = (schema[fieldName] as NonNullable<(typeof schema)[string]>).meta
    return checkValue(fieldName, meta.kind === 'array' && meta.item !== undefined ? meta.item : meta, value)
  }

  return {
    name,
    schema,
    async create(data: CreateInput<S>, options?: ModelOptions) {
      const doc = prepare(data, 'create')
      try {
        const result = await collection().insertOne(doc, { session: sessionOf(options) })
        return hydrate({ _id: result.insertedId, ...doc })
      } catch (error) {
        throw translate(error)
      }
    },
    async find(id: string, options?: ModelOptions) {
      if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null
      const raw = await collection().findOne({ _id: toId(id) }, { session: sessionOf(options) })
      return raw === null ? null : hydrate(raw)
    },
    async findOrFail(id: string, options?: ModelOptions) {
      const found = await this.find(id, options)
      if (found === null) throw notFound(id)
      return found
    },
    query: (options?: ModelOptions) => new Query(options),
    async update(id: string, data: UpdateInput<S>, options?: ModelOptions) {
      const set = prepare(data, 'update')
      try {
        const raw = await collection().findOneAndUpdate({ _id: toId(id) }, { $set: set }, { session: sessionOf(options), returnDocument: 'after' })
        if (raw === null) throw notFound(id)
        return hydrate(raw)
      } catch (error) {
        throw translate(error)
      }
    },
    async delete(id: string, options?: ModelOptions) {
      const result = await collection().deleteOne({ _id: toId(id) }, { session: sessionOf(options) })
      return result.deletedCount === 1
    },
    count: (options?: ModelOptions) => collection().countDocuments({}, { session: sessionOf(options) }),
    async syncIndexes() {
      const created: string[] = []
      for (const [key, def] of Object.entries(schema)) {
        if (def.meta.unique) created.push(await collection().createIndex({ [key]: 1 }, { unique: true, name: `${key}_unique` }))
      }
      return created
    },
  }
}
