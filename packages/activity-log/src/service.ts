import { randomUUID } from 'node:crypto'
import { FactoriaError, currentActor, redact, redactText } from '@factoria-js/core'
import type { Database, DbValue, QueryResult, Row } from '@factoria-js/database/contracts'
import type {
  ActivityBuilder,
  ActivityCauser,
  ActivityEntry,
  ActivityErrorInfo,
  ActivityLog,
  ActivityLogOptions,
  ActivityOutcome,
  ActivityQuery,
  ActivityRequestContext,
  ActivitySubject,
} from './contracts.ts'
import { chainBody, chainHash } from './chain.ts'
import { DEFAULT_ACTIVITY_TABLE } from './migration.ts'

type Reader = Pick<Database, 'from' | 'transaction'> & Partial<Pick<Database, 'schema'>>
type Key = { readonly type: string; readonly id: string }

const EXTENDED_COLUMNS = ['outcome', 'error_name', 'error_message', 'ip', 'user_agent', 'request_id'] as const

interface Config {
  readonly db: () => Reader
  readonly enabled: boolean
  readonly logName: string
  readonly table: string
  readonly causerType: string
  readonly redact: readonly string[]
  readonly chain: { readonly key: string | undefined } | undefined
  extendedSupported: boolean | undefined
}

/** What a builder has collected so far. `causer: undefined` means "ask the request context at log time". */
interface State {
  readonly logName: string | undefined
  readonly subject: Key | undefined
  readonly causer: Key | null | undefined
  readonly properties: Readonly<Record<string, unknown>>
  readonly event: string | undefined
  readonly batchId: string | undefined
  readonly outcome: ActivityOutcome | undefined
  readonly error: ActivityErrorInfo | null | undefined
  readonly ip: string | null | undefined
  readonly userAgent: string | null | undefined
  readonly requestId: string | null | undefined
}

const EMPTY: State = Object.freeze({
  logName: undefined,
  subject: undefined,
  causer: undefined,
  properties: Object.freeze({}),
  event: undefined,
  batchId: undefined,
  outcome: undefined,
  error: undefined,
  ip: undefined,
  userAgent: undefined,
  requestId: undefined,
})
const TYPE = /^[A-Za-z][A-Za-z0-9_.:-]*$/
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 1000
const DAY_MS = 86_400_000

/** FCT_E042 for one bad argument; the message is safe to show. */
function invalid(field: string, detail: string): FactoriaError {
  return new FactoriaError('FCT_E042', `activityLog ${field}: ${detail}`, { expose: true, issues: [{ pointer: `#/${field}`, detail }] })
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value === '') throw invalid(field, 'must be a non-empty string.')
  if (value.length > max) throw invalid(field, `must be at most ${max} characters.`)
  return value
}

function typeName(value: unknown, field: string): string {
  const name = text(value, field, 64)
  if (!TYPE.test(name)) throw invalid(field, 'must start with a letter and contain only letters, digits and _ . : -.')
  return name
}

function idText(value: unknown, field: string): string {
  if (typeof value === 'number' ? !Number.isFinite(value) : typeof value !== 'string' || value === '') throw invalid(field, 'must be a non-empty string or a finite number.')
  const asText = String(value)
  if (asText.length > 191) throw invalid(field, 'must be at most 191 characters.')
  return asText
}

function toKey(value: unknown, field: string, fallbackType: string | undefined): Key {
  if (typeof value !== 'object' || value === null) throw invalid(field, 'must be an object with an id.')
  const { id, type } = value as { readonly id?: unknown; readonly type?: unknown }
  const resolved = type === undefined ? fallbackType : type
  if (resolved === undefined) throw invalid(`${field}.type`, 'must be a non-empty string.')
  return { type: typeName(resolved, `${field}.type`), id: idText(id, `${field}.id`) }
}

/** Reads a stored `created_at` (driver instant, epoch number or text) as a `Temporal.Instant`. */
export function toInstant(value: unknown): Temporal.Instant {
  if (value instanceof Temporal.Instant) return value
  if (value instanceof Temporal.PlainDateTime) return value.toZonedDateTime('UTC').toInstant()
  if (typeof value === 'number' || typeof value === 'bigint') return Temporal.Instant.fromEpochMilliseconds(Number(value))
  const raw = String(value)
  // SQLite returns "2026-01-01 10:00:00"-style text for some column types.
  return Temporal.Instant.from(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`)
}

function parseProperties(value: DbValue | undefined): Readonly<Record<string, unknown>> {
  if (typeof value !== 'string') return {}
  try {
    const parsed = JSON.parse(value) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function toKeyOrNull(type: DbValue | undefined, id: DbValue | undefined): Key | null {
  return typeof type === 'string' && id !== null && id !== undefined ? { type, id: String(id) } : null
}

function toOutcomeValue(value: unknown): ActivityOutcome {
  if (value === 'success' || value === 'failure') return value
  throw invalid('outcome', "must be 'success' or 'failure'.")
}

function toErrorInfo(error: unknown): ActivityErrorInfo | null {
  if (error === undefined || error === null) return null
  if (error instanceof Error) {
    return { name: (error.name || 'Error').slice(0, 191), message: redactText(error.message) }
  }
  if (typeof error === 'object') {
    const rawName = Reflect.get(error, 'name')
    const rawMessage = Reflect.get(error, 'message')
    return {
      name: typeof rawName === 'string' && rawName !== '' ? rawName.slice(0, 191) : 'Error',
      message: redactText(typeof rawMessage === 'string' ? rawMessage : String(error)),
    }
  }
  return { name: 'Error', message: redactText(String(error)) }
}

function readHeader(headers: ActivityRequestContext['headers'], name: string): string | undefined {
  if (headers === undefined || headers === null) return undefined
  if (typeof (headers as Headers).get === 'function') {
    const value = (headers as Headers).get(name)
    return value === null ? undefined : value
  }
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && typeof value === 'string') return value
  }
  return undefined
}

function extractRequestMeta(ctx: ActivityRequestContext): { readonly ip: string | null; readonly userAgent: string | null; readonly requestId: string | null } {
  if (typeof ctx !== 'object' || ctx === null || Array.isArray(ctx)) {
    throw invalid('request', 'must be a request context object.')
  }
  const ip = typeof ctx.clientIp === 'string' && ctx.clientIp !== '' ? ctx.clientIp.slice(0, 64) : null
  const rawUa = readHeader(ctx.headers, 'user-agent') ?? ctx.request?.headers.get('user-agent') ?? undefined
  const userAgent = typeof rawUa === 'string' && rawUa !== '' ? rawUa.slice(0, 255) : null
  const requestId = typeof ctx.requestId === 'string' && ctx.requestId !== '' ? ctx.requestId.slice(0, 191) : null
  return { ip, userAgent, requestId }
}

function toErrorOrNull(name: DbValue | undefined, message: DbValue | undefined): ActivityErrorInfo | null {
  if (typeof name !== 'string' && typeof message !== 'string') return null
  return { name: typeof name === 'string' ? name : 'Error', message: typeof message === 'string' ? message : '' }
}

function toEntry(row: Row): ActivityEntry {
  const hasExtended = row.outcome !== undefined || row.ip !== undefined || row.request_id !== undefined
  return {
    id: Number(row.id),
    logName: String(row.log_name),
    description: String(row.description),
    event: typeof row.event === 'string' ? row.event : null,
    subject: toKeyOrNull(row.subject_type, row.subject_id),
    causer: toKeyOrNull(row.causer_type, row.causer_id),
    properties: parseProperties(row.properties),
    batchId: typeof row.batch_id === 'string' ? row.batch_id : null,
    createdAt: toInstant(row.created_at),
    ...(!hasExtended
      ? {}
      : {
          outcome: row.outcome === 'success' || row.outcome === 'failure' ? row.outcome : null,
          error: toErrorOrNull(row.error_name, row.error_message),
          ip: typeof row.ip === 'string' ? row.ip : null,
          userAgent: typeof row.user_agent === 'string' ? row.user_agent : null,
          requestId: typeof row.request_id === 'string' ? row.request_id : null,
        }),
  }
}

async function extendedColumnsAvailable(config: Config): Promise<boolean> {
  if (config.extendedSupported === true) return true
  const schema = config.db().schema
  if (schema === undefined) return false
  const cols = await schema.columns(config.table).catch(() => undefined)
  if (cols === undefined) return false
  const names = new Set(cols.map((column) => column.name))
  const hasAll = EXTENDED_COLUMNS.every((col) => names.has(col))
  if (hasAll) config.extendedSupported = true
  return hasAll
}

function pageSize(query: ActivityQuery | undefined): number {
  const limit = query?.limit ?? DEFAULT_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw invalid('limit', `must be an integer from 1 to ${MAX_LIMIT}.`)
  return limit
}

function cursor(query: ActivityQuery | undefined): number | undefined {
  const before = query?.before
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw invalid('before', 'must be a positive integer (the id of the last entry of the previous page).')
  return before
}

async function fetchPage(config: Config, query: ActivityQuery | undefined, narrow?: (builder: ReturnType<Reader['from']>) => ReturnType<Reader['from']>): Promise<readonly ActivityEntry[]> {
  const limit = pageSize(query)
  const before = cursor(query)
  const logName = query?.logName === undefined ? undefined : text(query.logName, 'logName', 191)
  const subjectType = query?.subject === undefined ? undefined : typeName(query.subject.type, 'subject.type')
  const subjectId = query?.subject?.id === undefined ? undefined : idText(query.subject.id, 'subject.id')
  const causer = query?.causer === undefined ? undefined : toKey(query.causer, 'causer', config.causerType)
  const event = query?.event === undefined ? undefined : text(query.event, 'event', 64)
  const batchId = query?.batchId === undefined ? undefined : text(query.batchId, 'batchId', 36)
  const outcome = query?.outcome === undefined ? undefined : toOutcomeValue(query.outcome)

  if (outcome !== undefined && !(await extendedColumnsAvailable(config))) return []

  let builder = config.db().from(config.table)
  if (narrow !== undefined) builder = narrow(builder)
  if (logName !== undefined) builder = builder.where('log_name', logName)
  if (subjectType !== undefined) builder = builder.where('subject_type', subjectType)
  if (subjectId !== undefined) builder = builder.where('subject_id', subjectId)
  if (causer !== undefined) builder = builder.where('causer_type', causer.type).where('causer_id', causer.id)
  if (event !== undefined) builder = builder.where('event', event)
  if (batchId !== undefined) builder = builder.where('batch_id', batchId)
  if (outcome !== undefined) builder = builder.where('outcome', outcome)
  if (before !== undefined) builder = builder.where('id', '<', before)
  const rows = await builder.orderBy('id', 'desc').limit(limit).get()
  return rows.map(toEntry)
}

/**
 * Appends one row to the chain inside a transaction: the previous row's hash is read and the new hash written in the same
 * unit, so concurrent writers on one database cannot both chain to the same predecessor on SQLite (one writer at a time).
 * On PostgreSQL or MySQL two concurrent transactions may read the same predecessor; `verifyActivityChain()` then reports
 * a `link` break, so the chain stays detectable but not forked silently.
 */
async function insertChained(config: Config, values: Record<string, DbValue>, createdAt: Temporal.Instant): Promise<QueryResult> {
  return config.db().transaction(async (trx) => {
    const last = await trx.from(config.table).orderBy('id', 'desc').first()
    const prev = typeof last?.hash === 'string' ? last.hash : null
    const hash = chainHash(config.chain?.key, prev, chainBody(values, createdAt.epochMilliseconds))
    return trx.from(config.table).insert({ ...values, prev_hash: prev, hash })
  })
}

async function write(config: Config, state: State, description: string): Promise<ActivityEntry | undefined> {
  if (!config.enabled) return undefined
  const summary = text(description, 'description', 65_535)
  const logName = state.logName ?? config.logName
  const actor: unknown = state.causer === undefined ? currentActor() : state.causer
  const causer = actor === null || actor === undefined ? null : toKey(actor, 'causer', config.causerType)
  const encoded = JSON.stringify(redact(state.properties, config.redact))
  // The round trip gives plain objects (redact() returns prototype-less ones), equal to what a read returns.
  const properties = JSON.parse(encoded) as Readonly<Record<string, unknown>>
  // Whole milliseconds: the chain hashes the stored time, and a finer value would not survive a round trip through the database.
  const createdAt = Temporal.Instant.fromEpochMilliseconds(Temporal.Now.instant().epochMilliseconds)
  const baseValues: Record<string, DbValue> = {
    log_name: logName,
    description: summary,
    event: state.event ?? null,
    subject_type: state.subject?.type ?? null,
    subject_id: state.subject?.id ?? null,
    causer_type: causer?.type ?? null,
    causer_id: causer?.id ?? null,
    properties: encoded,
    batch_id: state.batchId ?? null,
    created_at: createdAt,
  }

  const useExtended = await extendedColumnsAvailable(config)
  const extendedValues: Record<string, DbValue> = {
    outcome: state.outcome ?? null,
    error_name: state.error?.name ?? null,
    error_message: state.error?.message ?? null,
    ip: state.ip ?? null,
    user_agent: state.userAgent ?? null,
    request_id: state.requestId ?? null,
  }

  let wroteExtended = useExtended
  let result
  if (config.chain !== undefined) {
    result = await insertChained(config, { ...baseValues, ...(useExtended ? extendedValues : {}) }, createdAt)
  } else if (useExtended) {
    try {
      result = await config.db().from(config.table).insert({ ...baseValues, ...extendedValues })
    } catch (error) {
      // Fallback if columns disappeared (e.g. migration rolled back in-process).
      config.extendedSupported = false
      if (await extendedColumnsAvailable(config)) throw error
      wroteExtended = false
      result = await config.db().from(config.table).insert(baseValues)
    }
  } else {
    result = await config.db().from(config.table).insert(baseValues)
  }

  const generated: unknown = result.insertId ?? result.rows[0]?.id
  return {
    id: Number(generated ?? 0),
    logName,
    description: summary,
    event: state.event ?? null,
    subject: state.subject ?? null,
    causer,
    properties,
    batchId: state.batchId ?? null,
    createdAt,
    ...(!wroteExtended
      ? {}
      : {
          outcome: state.outcome ?? null,
          error: state.error ?? null,
          ip: state.ip ?? null,
          userAgent: state.userAgent ?? null,
          requestId: state.requestId ?? null,
        }),
  }
}

function builderOf(config: Config, state: State): ActivityBuilder {
  const next = (change: Partial<State>): ActivityBuilder => builderOf(config, { ...state, ...change })
  return Object.freeze({
    in: (name: string) => next({ logName: text(name, 'logName', 191) }),
    on: (subject: ActivitySubject) => next({ subject: toKey(subject, 'subject', undefined) }),
    by: (causer: ActivityCauser | null) => next({ causer: causer === null ? null : toKey(causer, 'causer', config.causerType) }),
    with: (properties: Readonly<Record<string, unknown>>) => {
      if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) throw invalid('properties', 'must be an object.')
      return next({ properties: { ...state.properties, ...properties } })
    },
    event: (name: string) => next({ event: text(name, 'event', 64) }),
    outcome: (outcome: ActivityOutcome, error?: unknown) => next({ outcome: toOutcomeValue(outcome), error: toErrorInfo(error) }),
    request: (ctx: ActivityRequestContext) => next(extractRequestMeta(ctx)),
    log: (description: string) => write(config, state, description),
  })
}

function chainOf(value: ActivityLogOptions['hashChain']): Config['chain'] {
  if (value === undefined || value === false) return undefined
  if (value === true) return { key: undefined }
  return { key: value.key === undefined ? undefined : text(value.key, 'hashChain.key', 4096) }
}

function validateOptions(options: ActivityLogOptions | undefined): Omit<Config, 'db' | 'extendedSupported'> {
  try {
    return {
      enabled: options?.enabled ?? true,
      logName: text(options?.logName ?? 'default', 'logName', 191),
      table: typeName(options?.table ?? DEFAULT_ACTIVITY_TABLE, 'table'),
      causerType: typeName(options?.causerType ?? 'user', 'causerType'),
      redact: options?.redact ?? [],
      chain: chainOf(options?.hashChain),
    }
  } catch (error) {
    throw new FactoriaError('FCT_E024', `activityLog: invalid option, ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

/** Checks plugin options and fills the defaults; a bad value is FCT_E024. */
export function validateActivityLogOptions(options: ActivityLogOptions | undefined): void {
  validateOptions(options)
}

/**
 * Makes the activity-log service over a database. `database` is read on every call, so pass
 * `() => app.container.make('db')`. The table must exist: run `activityLogMigration()` first.
 */
export function createActivityLog(database: () => Reader, options: ActivityLogOptions = {}): ActivityLog {
  const config: Config = { db: database, extendedSupported: undefined, ...validateOptions(options) }
  const root = builderOf(config, EMPTY)
  return Object.freeze({
    ...root,
    batch: <T>(work: (log: ActivityBuilder) => Promise<T>): Promise<T> => work(builderOf(config, { ...EMPTY, batchId: randomUUID() })),
    query: (query?: ActivityQuery) => fetchPage(config, query),
    forSubject: (subject: ActivitySubject, query?: ActivityQuery) => {
      const key = toKey(subject, 'subject', undefined)
      return fetchPage(config, query, (builder) => builder.where('subject_type', key.type).where('subject_id', key.id))
    },
    causedBy: (causer: ActivityCauser, query?: ActivityQuery) => {
      const key = toKey(causer, 'causer', config.causerType)
      return fetchPage(config, query, (builder) => builder.where('causer_type', key.type).where('causer_id', key.id))
    },
    inLog: (name: string, query?: ActivityQuery) => {
      const logName = text(name, 'logName', 191)
      return fetchPage(config, query, (builder) => builder.where('log_name', logName))
    },
    prune: async (pruneOptions: { readonly olderThanDays: number }) => {
      const days = pruneOptions.olderThanDays
      if (typeof days !== 'number' || !Number.isFinite(days) || days < 0) throw invalid('olderThanDays', 'must be a number of 0 or more.')
      const cutoff = Temporal.Now.instant().subtract({ milliseconds: Math.round(days * DAY_MS) })
      return await config.db().from(config.table).where('created_at', '<', cutoff).delete()
    },
  })
}
