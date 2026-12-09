import { readFileSync } from '@factoria-js/support/fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { FactoriaError } from './errors.ts'
import type { EnvDefinition, EnvIssue, EnvParseResult, EnvRule, EnvShape, EnvValues, InferEnv, LoadEnvOptions, StandardSchemaV1 } from './contracts.ts'

const ok = <T>(value: T): EnvParseResult<T> => ({ ok: true, value })
const fail = (message: string): EnvParseResult<never> => ({ ok: false, message })
const isMissing = (raw: string | undefined): raw is undefined => raw === undefined || raw === ''

/** Builds a rule: handles the missing / default / optional cases, `convert` handles a present value. */
function rule<T>(
  kind: string,
  secret: boolean,
  settings: EnvMetadata & { readonly default?: T; readonly optional?: boolean; readonly choices?: readonly string[] },
  convert: (raw: string, key: string) => EnvParseResult<T>,
): EnvRule<T> {
  return {
    kind,
    secret,
    ...(settings.description !== undefined ? { description: settings.description } : {}),
    ...(settings.group !== undefined ? { group: settings.group } : {}),
    ...(settings.optional !== undefined ? { optional: settings.optional } : {}),
    ...(settings.choices !== undefined ? { choices: settings.choices } : {}),
    ...(settings.default !== undefined ? { default: settings.default } : {}),
    parse(raw, key) {
      if (isMissing(raw)) {
        if (settings.default !== undefined) return ok(settings.default)
        if (settings.optional === true) return ok(undefined as T)
        return fail(`${key} is required`)
      }
      return convert(raw, key)
    },
  }
}

/** Metadata written into `.env.example` by `fct env:example`. */
export interface EnvMetadata {
  /** One line describing the variable. */
  readonly description?: string
  /** Section heading in `.env.example`; variables sharing a group are written together. */
  readonly group?: string
}
export interface StringOptions extends EnvMetadata {
  readonly default?: string
  readonly optional?: boolean
  readonly choices?: readonly string[]
}
export interface NumberOptions extends EnvMetadata {
  readonly default?: number
  readonly optional?: boolean
  readonly min?: number
  readonly max?: number
  readonly int?: boolean
}
export interface BooleanOptions extends EnvMetadata {
  readonly default?: boolean
}
export interface UrlOptions extends EnvMetadata {
  readonly default?: string
  readonly optional?: boolean
  /** Allowed schemes without the colon, e.g. `['postgres', 'postgresql']`. */
  readonly protocols?: readonly string[]
}
export interface SecretOptions extends EnvMetadata {
  readonly optional?: boolean
  readonly minLength?: number
}

const TRUE = new Set(['true', '1', 'yes'])
const FALSE = new Set(['false', '0', 'no'])

function stringRule(options: StringOptions & { readonly optional: true }): EnvRule<string | undefined>
function stringRule(options?: StringOptions): EnvRule<string>
function stringRule(options: StringOptions = {}): EnvRule<string | undefined> {
  return rule('string', false, options, (raw) => {
    if (options.choices !== undefined && !options.choices.includes(raw)) {
      return fail(`must be one of: ${options.choices.join(', ')}`)
    }
    return ok(raw)
  })
}

function numberRule(options: NumberOptions & { readonly optional: true }): EnvRule<number | undefined>
function numberRule(options?: NumberOptions): EnvRule<number>
function numberRule(options: NumberOptions = {}): EnvRule<number | undefined> {
  return rule('number', false, options, (raw) => {
    const value = Number(raw.trim())
    if (raw.trim() === '' || !Number.isFinite(value)) return fail('must be a number')
    if (options.int === true && !Number.isInteger(value)) return fail('must be an integer')
    if (options.min !== undefined && value < options.min) return fail(`must be at least ${options.min}`)
    if (options.max !== undefined && value > options.max) return fail(`must be at most ${options.max}`)
    return ok(value)
  })
}

function booleanRule(options: BooleanOptions = {}): EnvRule<boolean> {
  return rule<boolean>('boolean', false, options, (raw) => {
    const value = raw.trim().toLowerCase()
    if (TRUE.has(value)) return ok(true)
    if (FALSE.has(value)) return ok(false)
    return fail('must be true, false, 1, 0, yes or no')
  })
}

function urlRule(options: UrlOptions & { readonly optional: true }): EnvRule<string | undefined>
function urlRule(options?: UrlOptions): EnvRule<string>
function urlRule(options: UrlOptions = {}): EnvRule<string | undefined> {
  return rule('url', false, options, (raw) => {
    if (!URL.canParse(raw)) return fail('must be a valid URL')
    if (options.protocols !== undefined) {
      const protocol = new URL(raw).protocol.slice(0, -1)
      if (!options.protocols.includes(protocol)) return fail(`must use one of the protocols: ${options.protocols.join(', ')}`)
    }
    return ok(raw)
  })
}

function secretRule(options: SecretOptions & { readonly optional: true }): EnvRule<string | undefined>
function secretRule(options?: SecretOptions): EnvRule<string>
function secretRule(options: SecretOptions = {}): EnvRule<string | undefined> {
  return rule('secret', true, options, (raw) => {
    if (options.minLength !== undefined && raw.length < options.minLength) return fail(`must be at least ${options.minLength} characters`)
    return ok(raw)
  })
}

/** Options of `Env.list()`. */
export interface ListOptions extends EnvMetadata {
  readonly default?: readonly string[]
  readonly optional?: boolean
  /** Splits the raw value; defaults to `,`. */
  readonly separator?: string
}
/** Options of `Env.json()`. */
export interface JsonOptions<T = unknown> extends EnvMetadata {
  /** Default value used when the variable is missing or empty. */
  readonly default?: NoInfer<T>
  /** When true, missing values resolve to `undefined` instead of failing. */
  readonly optional?: boolean
  /** Standard Schema used to validate and type the parsed JSON value. */
  readonly schema?: StandardSchemaV1<unknown, T>
  /** When true, marks the value as secret so validation errors hide details and `env:example` omits the default. */
  readonly secret?: boolean
}

function listRule(options: ListOptions & { readonly optional: true }): EnvRule<readonly string[] | undefined>
function listRule(options?: ListOptions): EnvRule<readonly string[]>
function listRule(options: ListOptions = {}): EnvRule<readonly string[] | undefined> {
  const separator = options.separator ?? ','
  return rule<readonly string[] | undefined>('list', false, options, (raw) => ok(raw.split(separator).map((item) => item.trim()).filter((item) => item !== '')))
}

function issuePath(issue: StandardSchemaV1.Issue): string {
  return (issue.path ?? [])
    .map((segment) => String(typeof segment === 'object' ? segment.key : segment))
    .join('.')
}

function jsonRule<T = unknown>(options: JsonOptions<T> & { readonly optional: true }): EnvRule<T | undefined>
function jsonRule<T = unknown>(options?: JsonOptions<T>): EnvRule<T>
function jsonRule<T = unknown>(options: JsonOptions<T> = {}): EnvRule<T | undefined> {
  const secret = options.secret === true
  return rule<T | undefined>('json', secret, options, (raw) => {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return fail('must be valid JSON')
    }
    if (options.schema === undefined) return ok(parsed as T)
    let result: StandardSchemaV1.Result<T> | Promise<StandardSchemaV1.Result<T>>
    try {
      result = options.schema['~standard'].validate(parsed)
    } catch (error) {
      return fail(secret ? 'failed validation' : error instanceof Error ? error.message : String(error))
    }
    if (
      result instanceof Promise ||
      (typeof result === 'object' && result !== null && 'then' in result && typeof (result as PromiseLike<unknown>).then === 'function')
    ) {
      void Promise.resolve(result).catch(() => undefined)
      return fail('async schemas are not supported in env validation')
    }
    if (result.issues !== undefined) {
      if (secret) {
        const paths = result.issues.map(issuePath).filter((path) => path !== '')
        return fail(paths.length > 0 ? `failed validation at: ${paths.join(', ')}` : 'failed validation')
      }
      const message = result.issues
        .map((issue) => {
          const path = issuePath(issue)
          return path === '' ? issue.message : `${path}: ${issue.message}`
        })
        .join('; ')
      return fail(message)
    }
    return ok(result.value)
  })
}

function enumRule<const V extends readonly [string, ...string[]]>(values: V, options: EnvMetadata & { readonly default?: V[number] } = {}): EnvRule<V[number]> {
  return rule<V[number]>('enum', false, { ...options, choices: values }, (raw) => (values.includes(raw) ? ok(raw as V[number]) : fail(`must be one of: ${values.join(', ')}`)))
}

/** Rule builders for `defineEnv()`. A rule with `optional: true` types as `T | undefined`. */
export const Env = {
  string: stringRule,
  number: numberRule,
  boolean: booleanRule,
  url: urlRule,
  /** A string that never appears in error messages or `fct env:check` output. */
  secret: secretRule,
  enum: enumRule,
  /** Comma-separated (or `separator`) items, trimmed, empty items dropped. */
  list: listRule,
  /** Parsed with `JSON.parse`; a malformed value is an `FCT_E010` problem like any other. */
  json: jsonRule,
}

/** Declares the env variables an app needs; pass the result to `loadEnv()` or `createApp({ env })`. */
export function defineEnv<const S extends EnvShape>(shape: S): EnvDefinition<S> {
  return { shape }
}

function readEnvFile(path: string): Record<string, string | undefined> {
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new FactoriaError('FCT_E010', `Cannot read ${path}: ${(error as Error).message}`, { cause: error })
  }
  return parseEnv(content)
}

/**
 * Reads `.env`, then `.env.[APP_ENV]` (later wins), lets the process environment win over
 * both, and validates every key of the definition. All failures are reported in one FCT_E010.
 */
export function loadEnv<S extends EnvShape>(definition: EnvDefinition<S>, options: LoadEnvOptions): Readonly<InferEnv<S>> {
  const processEnv = options.processEnv ?? process.env
  const appEnv = options.appEnv ?? processEnv.APP_ENV ?? 'local'
  if (!/^[\w.-]+$/.test(appEnv) || appEnv.includes('..')) {
    throw new FactoriaError('FCT_E010', 'APP_ENV: may only contain letters, digits, "_", "-" and "."', {
      meta: { issues: [{ key: 'APP_ENV', message: 'may only contain letters, digits, "_", "-" and "."' }] },
    })
  }

  const merged: Record<string, string | undefined> = Object.create(null)
  const layers: Record<string, string | undefined>[] = []
  if (options.files !== false) {
    layers.push(readEnvFile(join(options.rootDir, '.env')), readEnvFile(join(options.rootDir, `.env.${appEnv}`)))
  }
  layers.push(processEnv as Record<string, string | undefined>)
  for (const layer of layers) {
    for (const key of Object.keys(layer)) {
      if (layer[key] !== undefined) merged[key] = layer[key]
    }
  }

  const values: Record<string, unknown> = Object.create(null)
  const issues: EnvIssue[] = []
  for (const key of Object.keys(definition.shape)) {
    const envRule = definition.shape[key]
    if (envRule === undefined) continue
    const result = envRule.parse(merged[key], key)
    if (result.ok) values[key] = result.value
    else issues.push({ key, message: result.message })
  }

  if (issues.length > 0) {
    const lines = issues.map((issue) => `  ${issue.key}: ${issue.message}`)
    throw new FactoriaError('FCT_E010', `Invalid environment (${issues.length}):\n${lines.join('\n')}`, { meta: { issues } })
  }
  return Object.freeze(values) as Readonly<InferEnv<S>>
}

let currentEnv: Readonly<Record<string, unknown>> | undefined

/**
 * Makes `values` the environment read by `env()`.
 * @internal
 */
export function setCurrentEnv(values: Readonly<Record<string, unknown>> | undefined): void {
  currentEnv = values
}

/** Typed read of a validated env value from the environment loaded by the current application. */
export function env<K extends keyof EnvValues & string>(key: K): EnvValues[K] {
  if (currentEnv === undefined || !Object.hasOwn(currentEnv, key)) {
    throw new FactoriaError('FCT_E010', `${key}: no validated value. Declare it with defineEnv() and pass the definition to createApp({ env }).`)
  }
  return currentEnv[key] as EnvValues[K]
}
