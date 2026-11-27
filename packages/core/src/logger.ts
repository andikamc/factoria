import { currentContext } from './context.ts'
import type { LogDestination, LogFn, LogLevel, Logger, LoggerOptions } from './contracts.ts'

const LEVELS: Readonly<Record<LogLevel | 'silent', number>> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: Infinity,
}

/**
 * A key is sensitive when its normalized form (lowercase, no `-` or `_`) contains one of these, so
 * `access_token`, `x-api-key`, `newPassword` and `Proxy-Authorization` are all caught.
 */
const SENSITIVE_FRAGMENTS = [
  'password',
  'passwd',
  'passphrase',
  'dbpass',
  'secret',
  'token',
  'authorization',
  'cookie',
  'apikey',
  'privatekey',
  'credential',
  'appkey',
  'sessionid',
] as const

const SENSITIVE_WORD = /^(?:pass|pwd)\d*$/

const REDACTED = '[REDACTED]'
const PASSWORD_PLACEHOLDER = 'REDACTEDPASSWORD'
const MAX_DEPTH = 20

type PlainObject = Record<string, unknown>

interface Redactor {
  readonly keys: ReadonlySet<string>
  readonly paths: ReadonlySet<string>
  readonly maxDepth: number
  readonly maxArray: number
  readonly maxString: number
}

const normalizeKey = (key: string): string => key.toLowerCase().replaceAll('-', '').replaceAll('_', '')

function createRedactor(extra: readonly string[], limits: { readonly maxDepth?: number; readonly maxArray?: number; readonly maxString?: number } = {}): Redactor {
  const keys = new Set<string>()
  const paths = new Set<string>()
  for (const entry of extra) {
    if (entry.includes('.')) paths.add(entry.split('.').map(normalizeKey).join('.'))
    else keys.add(normalizeKey(entry))
  }
  return { keys, paths, maxDepth: limits.maxDepth ?? MAX_DEPTH, maxArray: limits.maxArray ?? Infinity, maxString: limits.maxString ?? Infinity }
}

const EMPTY_REDACTOR = createRedactor([])

function hasSensitiveWord(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
  return words.some((word) => SENSITIVE_WORD.test(word))
}

function isSensitiveKey(redactor: Redactor, key: string, childPath: string): boolean {
  const normalized = normalizeKey(key)
  if (redactor.keys.has(normalized)) return true
  if (SENSITIVE_FRAGMENTS.some((fragment) => normalized.includes(fragment))) return true
  if (hasSensitiveWord(key)) return true
  return redactor.paths.size > 0 && redactor.paths.has(childPath.split('.').map(normalizeKey).join('.'))
}

/** Cuts `text` to `max` characters and appends `…`; shorter text, or no limit, is returned unchanged. */
function cutText(text: string, max: number): string {
  if (text.length <= max) return text
  const chars = [...text]
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text
}

/** Replaces the password of a URL value (`postgres://user:pw@host/db`), leaving everything else intact. */
function redactUrlPassword(value: string): string {
  if (!value.includes('://') || !URL.canParse(value)) return value
  const url = new URL(value)
  if (url.password === '') return value
  // The URL setter percent-encodes "[" and "]", so mask with a plain placeholder and swap the marker in afterwards.
  url.password = PASSWORD_PLACEHOLDER
  return url.href.replace(PASSWORD_PLACEHOLDER, REDACTED)
}

function serializeError(error: Error, redactor: Redactor, path: string, ancestors: object[]): PlainObject {
  const out: PlainObject = Object.create(null)
  out.type = error.name
  out.message = typeof error.message === 'string' ? redactUrlPassword(error.message) : error.message
  out.stack = error.stack
  const code = (error as { code?: unknown }).code
  if (code !== undefined) out.code = code
  if (error.cause !== undefined) out.cause = sanitize(error.cause, redactor, `${path}.cause`, ancestors, 1)
  return out
}

function sanitize(value: unknown, redactor: Redactor, path: string, ancestors: object[], depth: number): unknown {
  switch (typeof value) {
    case 'bigint':
      return value.toString()
    case 'function':
    case 'symbol':
      return undefined
    case 'string':
      return cutText(redactUrlPassword(value), redactor.maxString)
    case 'object':
      break
    default:
      return value
  }
  if (value === null) return null
  if (ancestors.includes(value)) return '[Circular]'
  if (depth > redactor.maxDepth) return '[MaxDepth]'
  if (value instanceof Error) return serializeError(value, redactor, path, [...ancestors, value])

  const toJSON = (value as { toJSON?: unknown }).toJSON
  if (typeof toJSON === 'function') return sanitize(toJSON.call(value), redactor, path, ancestors, depth + 1)

  const next = [...ancestors, value]
  if (Array.isArray(value)) {
    return value.slice(0, redactor.maxArray).map((item, index) => sanitize(item, redactor, `${path}.${index}`, next, depth + 1))
  }

  const out: PlainObject = Object.create(null)
  const entries = value instanceof Map ? [...value.entries()].map(([k, v]) => [String(k), v] as const) : Object.entries(value)
  for (const [key, item] of entries) {
    const childPath = path === '' ? key : `${path}.${key}`
    out[key] = isSensitiveKey(redactor, key, childPath) ? REDACTED : sanitize(item, redactor, childPath, next, depth + 1)
  }
  return out
}

/**
 * Returns a copy of `value` that is safe to log or print: sensitive keys (see the list above) and
 * the dotted paths in `extraPaths` become `[REDACTED]`, URL passwords are masked, errors are
 * serialized and cycles are cut. Pure: the input is never modified.
 */
export function redact(value: unknown, extraPaths: readonly string[] = [], limits: RedactLimits = {}): unknown {
  return sanitize(value, createRedactor(extraPaths, limits), '', [], 0)
}

/** Depth, array and string limits for `redact()`. Omitted limits keep today's behaviour: depth 20, no array or string cap. */
export interface RedactLimits {
  readonly maxDepth?: number
  readonly maxArray?: number
  readonly maxString?: number
}

/** Options for {@link redactText}. */
export interface RedactTextOptions {
  /** Cut the result to at most this many characters, appending `…`. */
  readonly maxLength?: number
  /** Strip `?query` from `scheme://...` URLs before returning. */
  readonly stripQuery?: boolean
  /** Exact secret strings to replace with `[REDACTED]`. */
  readonly secrets?: readonly string[]
}

function redactUrl(raw: string, stripQuery: boolean): string {
  let candidate = raw
  let suffix = ''
  while (candidate.length > 0 && /[.,;:!?]$/.test(candidate)) {
    suffix = candidate.slice(-1) + suffix
    candidate = candidate.slice(0, -1)
  }
  if (!URL.canParse(candidate)) return redactUrlPassword(raw)
  let out = redactUrlPassword(candidate)
  if (stripQuery) {
    const queryStart = out.indexOf('?')
    if (queryStart !== -1) {
      const hashStart = out.indexOf('#', queryStart)
      out = hashStart === -1 ? out.slice(0, queryStart) : out.slice(0, queryStart) + out.slice(hashStart)
    }
  }
  return `${out}${suffix}`
}

/**
 * Masks secrets in free text: `key=value` and `key: value` pairs whose key is a sensitive name
 * (the logger's own list), the password of `scheme://user:password@host` URLs (and optionally their
 * query strings via `stripQuery: true`), and any literal strings listed in `secrets`. A value ends
 * at whitespace, `&`, `;` or a comma that starts another pair. With `maxLength`, the result is cut
 * to that many characters and ends with `…`. The input string is never modified.
 */
export function redactText(text: string, options: RedactTextOptions = {}): string {
  let masked = text
  // Scan URLs first so query strings can be stripped cleanly before key=value runs.
  if (masked.includes('://')) {
    const stripQuery = options.stripQuery === true
    // The scheme length is bounded, so a long run of letters and dots without `://` cannot be retried from every position.
    masked = masked.replace(/[a-z][a-z0-9+.-]{0,31}:\/\/[^\s"'<>()[\]]+/gi, (rawUrl) => redactUrl(rawUrl, stripQuery))
  }
  // A key may only start after a delimiter, so a long run without `=` is scanned once, not from every position.
  masked = masked.replace(/(?<![^\s&=;,?])([^\s&=;,?]+)=((?:[^\s&;,]|,(?![^\s&;,=]+=))*)/g, (match, key: string) =>
    isSensitiveKey(EMPTY_REDACTOR, key, key) ? `${key}=${REDACTED}` : match,
  )
  // Likewise for `key: value`: start after a delimiter and skip `scheme://` via `:(?:[ \t]+|(?!\/\/))`.
  if (masked.includes(':')) {
    masked = masked.replace(
      /(?<![^\s:;,?({["'])(?:"([^"\s=:,;?]+)"|([^\s=:,;?({["']+)):([ \t]+|(?!\/\/))(?:"[^"\n]*"|'[^'\n]*'|(?:(?:Bearer|Basic|Digest)[ \t]+)?(?:[^\s&;,)}\]"']|,(?!\s|$|[^\s&;,=:]+[=:]))+)/gi,
      (match, quotedKey: string | undefined, bareKey: string | undefined, sep: string) => {
        const key = quotedKey ?? bareKey ?? ''
        if (!isSensitiveKey(EMPTY_REDACTOR, key, key)) return match
        return quotedKey !== undefined ? `"${quotedKey}":${sep}${REDACTED}` : `${bareKey}:${sep}${REDACTED}`
      },
    )
  }
  if (options.secrets !== undefined && options.secrets.length > 0) {
    const unique = [...new Set(options.secrets.filter((secret) => secret.length > 0))].toSorted((a, b) => b.length - a.length)
    if (unique.length > 0) {
      const pattern = new RegExp(unique.map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g')
      masked = masked.replace(pattern, REDACTED)
    }
  }
  return cutText(masked, options.maxLength ?? Infinity)
}

interface LoggerCore {
  readonly level: LogLevel | 'silent'
  readonly threshold: number
  readonly redactor: Redactor
  readonly destination: LogDestination
}

function createLoggerWith(core: LoggerCore, bindings: Readonly<Record<string, unknown>>): Logger {
  const write = (level: LogLevel, first: unknown, second: unknown): void => {
    if (LEVELS[level] < core.threshold) return
    let message = ''
    let fields: Readonly<Record<string, unknown>> | undefined
    if (typeof first === 'string') {
      message = first
      fields = second as Readonly<Record<string, unknown>> | undefined
    } else {
      fields = first instanceof Error ? { err: first } : (first as Readonly<Record<string, unknown>> | undefined)
      if (typeof second === 'string') message = second
    }

    const record: PlainObject = Object.create(null)
    for (const source of [bindings, fields]) {
      if (source === undefined) continue
      const clean = sanitize(source, core.redactor, '', [], 0) as PlainObject
      for (const key of Object.keys(clean)) record[key] = clean[key]
    }
    // Written last so bindings and fields cannot forge them.
    record.level = level
    record.time = new Date().toISOString()
    record.msg = message
    const requestId = currentContext()?.requestId
    if (requestId !== undefined) record.requestId = requestId
    else delete record.requestId
    core.destination.write(`${JSON.stringify(record)}\n`)
  }

  const method = (level: LogLevel): LogFn => ((first: unknown, second?: unknown) => write(level, first, second)) as LogFn

  return {
    level: core.level,
    trace: method('trace'),
    debug: method('debug'),
    info: method('info'),
    warn: method('warn'),
    error: method('error'),
    fatal: method('fatal'),
    isLevelEnabled: (level) => LEVELS[level] >= core.threshold,
    child: (extra) => createLoggerWith(core, { ...bindings, ...extra }),
  }
}

/** Creates a JSON-lines logger: one object per line with `level`, `time`, `msg`, bindings and fields. */
export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? 'info'
  const core: LoggerCore = {
    level,
    threshold: LEVELS[level],
    redactor: createRedactor(options.redact ?? []),
    destination: options.destination ?? { write: (line) => void process.stdout.write(line) },
  }
  return createLoggerWith(core, options.bindings ?? {})
}
