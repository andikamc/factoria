import { FactoriaError } from '@factoria-js/core'
import type { FlashInputOptions, Session } from './contracts.ts'

/** Flash key under which {@link flashInput} stores sanitized form input for {@link old}. */
export const OLD_INPUT_KEY = '_old_input'

/**
 * Normalized key fragments (lowercase, `-` and `_` removed) that {@link flashInput} never stores,
 * matching `@factoria-js/core`'s sensitive-key list (plus `passphrase`).
 */
export const SENSITIVE_INPUT_FRAGMENTS = [
  'password',
  'passwd',
  'passphrase',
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

const MAX_DEPTH = 20
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const normalizeKey = (key: string): string => key.toLowerCase().replaceAll('-', '').replaceAll('_', '')

function buildExceptSets(except: readonly string[] | undefined): { readonly keys: ReadonlySet<string>; readonly paths: ReadonlySet<string> } {
  const keys = new Set<string>()
  const paths = new Set<string>()
  for (const entry of except ?? []) {
    if (entry.includes('.')) paths.add(entry.split('.').map(normalizeKey).join('.'))
    else keys.add(normalizeKey(entry))
  }
  return { keys, paths }
}

function isSensitiveField(key: string, childPath: string, except: { readonly keys: ReadonlySet<string>; readonly paths: ReadonlySet<string> }): boolean {
  const normalized = normalizeKey(key)
  if (except.keys.has(normalized)) return true
  if (SENSITIVE_INPUT_FRAGMENTS.some((fragment) => normalized.includes(fragment))) return true
  return except.paths.size > 0 && except.paths.has(childPath.split('.').map(normalizeKey).join('.'))
}

function sanitizeValue(
  value: unknown,
  except: { readonly keys: ReadonlySet<string>; readonly paths: ReadonlySet<string> },
  path: string,
  ancestors: readonly object[],
  depth: number,
): unknown {
  if (value === null || value === undefined) return value
  switch (typeof value) {
    case 'boolean':
    case 'number':
    case 'string':
      return value
    case 'object':
      break
    default:
      return undefined
  }
  if (ancestors.includes(value) || depth > MAX_DEPTH) return undefined
  const next = [...ancestors, value]
  if (Array.isArray(value)) {
    return value.map((item, index) => sanitizeValue(item, except, `${path}.${index}`, next, depth + 1)).filter((item) => item !== undefined)
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) continue
    const childPath = path === '' ? key : `${path}.${key}`
    if (isSensitiveField(key, childPath, except)) continue
    const clean = sanitizeValue(item, except, childPath, next, depth + 1)
    if (clean !== undefined) out[key] = clean
  }
  return out
}

/**
 * Flashes form `input` to `session` under {@link OLD_INPUT_KEY} so it can be read on the next request with
 * {@link old}. Sensitive fields (passwords, tokens, secrets, etc. from {@link SENSITIVE_INPUT_FRAGMENTS}) and
 * any fields listed in `options.except` are omitted completely at every depth.
 */
export function flashInput(session: Session, input: Readonly<Record<string, unknown>>, options?: FlashInputOptions): void {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new FactoriaError('FCT_E042', 'flashInput: input must be a plain object.')
  }
  const clean = sanitizeValue(input, buildExceptSets(options?.except), '', [], 0) as Record<string, unknown>
  session.flash(OLD_INPUT_KEY, clean)
}

/**
 * Reads a value from the form input flashed by {@link flashInput} on the previous request.
 * Supports exact keys (`'email'`) and dotted paths (`'address.city'`), returning `fallback` when absent.
 */
export function old<T = unknown>(session: Session, key: string, fallback?: T): T | undefined {
  const stored = session.get<unknown>(OLD_INPUT_KEY)
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return fallback
  const root = stored as Record<string, unknown>
  if (!FORBIDDEN_KEYS.has(key) && Object.hasOwn(root, key)) {
    const direct = root[key]
    return direct === undefined ? fallback : (direct as T)
  }
  if (!key.includes('.')) return fallback
  let current: unknown = root
  for (const segment of key.split('.')) {
    if (FORBIDDEN_KEYS.has(segment) || typeof current !== 'object' || current === null || Array.isArray(current)) {
      return fallback
    }
    const record = current as Record<string, unknown>
    if (!Object.hasOwn(record, segment)) return fallback
    current = record[segment]
  }
  return current === undefined ? fallback : (current as T)
}
