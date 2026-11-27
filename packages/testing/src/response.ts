import { AssertionError, deepStrictEqual } from 'node:assert'
import type { TestResponse } from './contracts.ts'

/** Either a buffered `TestResponse` or an unread Fetch `Response`. */
export type ResponseLike = TestResponse | Response

/** Options for {@link assertSameResponse}. */
export interface SameResponseOptions {
  /** Header names to compare (case-insensitive). Default: `['content-type', 'location']`. */
  readonly headers?: readonly string[]
  /** Object keys in JSON bodies whose values are normalized to `<volatile>`. */
  readonly volatileKeys?: readonly string[]
  /** Regular expressions replaced with `<volatile>` in text bodies, JSON strings, and compared headers. */
  readonly volatilePatterns?: readonly RegExp[]
  /** Literal substrings replaced with `<volatile>` in text bodies, JSON strings, and compared headers. */
  readonly literals?: readonly string[]
}

const VOLATILE = '<volatile>'
const DEFAULT_HEADERS: readonly string[] = ['content-type', 'location']

function isTestResponse(value: ResponseLike): value is TestResponse {
  return 'raw' in value && typeof value.text === 'string'
}

async function readResponse(value: ResponseLike): Promise<{ readonly status: number; readonly headers: Headers; readonly text: string }> {
  if (isTestResponse(value)) return { status: value.status, headers: value.headers, text: value.text }
  if (value.bodyUsed) {
    throw new Error('assertSameResponse: Response body was already consumed; pass a TestResponse or an unread Response.')
  }
  return { status: value.status, headers: value.headers, text: await value.clone().text() }
}

function normalizeText(text: string, patterns: readonly RegExp[], literals: readonly string[]): string {
  let result = text
  for (const literal of literals) {
    if (literal !== '') result = result.replaceAll(literal, VOLATILE)
  }
  for (const pattern of patterns) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
    result = result.replace(new RegExp(pattern.source, flags), VOLATILE)
  }
  return result
}

function normalizeJson(
  value: unknown,
  volatileKeys: ReadonlySet<string>,
  patterns: readonly RegExp[],
  literals: readonly string[],
): unknown {
  if (typeof value === 'string') return normalizeText(value, patterns, literals)
  if (Array.isArray(value)) return value.map((item) => normalizeJson(item, volatileKeys, patterns, literals))
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      out[key] = volatileKeys.has(key) ? VOLATILE : normalizeJson(entry, volatileKeys, patterns, literals)
    }
    return out
  }
  return value
}

function tryParseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (text === '') return { ok: false }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}

function firstJsonDiff(actual: unknown, expected: unknown, path: string): string | undefined {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${path}: expected array, got ${JSON.stringify(actual)}`
    const len = Math.max(actual.length, expected.length)
    for (let index = 0; index < len; index++) {
      if (index >= expected.length) return `${path}[${index}]: unexpected extra element ${JSON.stringify(actual[index])}`
      if (index >= actual.length) return `${path}[${index}]: missing element ${JSON.stringify(expected[index])}`
      const nested = firstJsonDiff(actual[index], expected[index], `${path}[${index}]`)
      if (nested !== undefined) return nested
    }
    return undefined
  }
  if (typeof expected === 'object' && expected !== null) {
    if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) {
      return `${path}: expected object, got ${JSON.stringify(actual)}`
    }
    const aObj = actual as Record<string, unknown>
    const eObj = expected as Record<string, unknown>
    const keys = new Set([...Object.keys(eObj), ...Object.keys(aObj)])
    for (const key of keys) {
      if (!Object.hasOwn(eObj, key)) return `${path}.${key}: unexpected key (got ${JSON.stringify(aObj[key])})`
      if (!Object.hasOwn(aObj, key)) return `${path}.${key}: missing key (expected ${JSON.stringify(eObj[key])})`
      const nested = firstJsonDiff(aObj[key], eObj[key], `${path}.${key}`)
      if (nested !== undefined) return nested
    }
    return undefined
  }
  if (!Object.is(actual, expected)) return `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
  return undefined
}

function firstTextDiff(actual: string, expected: string): string {
  const actualLines = actual.split('\n')
  const expectedLines = expected.split('\n')
  const count = Math.max(actualLines.length, expectedLines.length)
  for (let index = 0; index < count; index++) {
    if (actualLines[index] !== expectedLines[index]) {
      return `body line ${index + 1}: expected ${JSON.stringify(expectedLines[index] ?? '<EOF>')}, got ${JSON.stringify(actualLines[index] ?? '<EOF>')}`
    }
  }
  return `body differs: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
}

/**
 * Compares `actual` and `expected` responses across status, selected headers, and JSON or text bodies,
 * replacing volatile keys, regex patterns, and literal substrings with `<volatile>` before diffing.
 * Throws an `AssertionError` describing every difference when they do not match.
 */
export async function assertSameResponse(
  actual: ResponseLike,
  expected: ResponseLike,
  options: SameResponseOptions = {},
): Promise<void> {
  const [act, exp] = await Promise.all([readResponse(actual), readResponse(expected)])
  const headerNames = options.headers ?? DEFAULT_HEADERS
  const volatileKeys = new Set(options.volatileKeys ?? [])
  const patterns = options.volatilePatterns ?? []
  const literals = options.literals ?? []
  const diffs: string[] = []

  if (act.status !== exp.status) {
    diffs.push(`status: expected ${exp.status}, got ${act.status}`)
  }

  for (const name of headerNames) {
    const rawActual = act.headers.get(name)
    const rawExpected = exp.headers.get(name)
    const normActual = rawActual === null ? null : normalizeText(rawActual, patterns, literals)
    const normExpected = rawExpected === null ? null : normalizeText(rawExpected, patterns, literals)
    if (normActual !== normExpected) {
      diffs.push(`header "${name.toLowerCase()}": expected ${JSON.stringify(normExpected)}, got ${JSON.stringify(normActual)}`)
    }
  }

  let bodyActual: unknown = normalizeText(act.text, patterns, literals)
  let bodyExpected: unknown = normalizeText(exp.text, patterns, literals)
  const parsedActual = tryParseJson(act.text)
  const parsedExpected = tryParseJson(exp.text)

  if (parsedActual.ok && parsedExpected.ok) {
    const normActual = normalizeJson(parsedActual.value, volatileKeys, patterns, literals)
    const normExpected = normalizeJson(parsedExpected.value, volatileKeys, patterns, literals)
    bodyActual = normActual
    bodyExpected = normExpected
    try {
      deepStrictEqual(normActual, normExpected)
    } catch {
      const detail = firstJsonDiff(normActual, normExpected, '$') ?? 'JSON bodies differ'
      diffs.push(`body (${detail})`)
    }
  } else if (bodyActual !== bodyExpected) {
    diffs.push(firstTextDiff(bodyActual as string, bodyExpected as string))
  }

  if (diffs.length > 0) {
    throw new AssertionError({
      message: `Responses do not match:\n- ${diffs.join('\n- ')}`,
      actual: { status: act.status, body: bodyActual },
      expected: { status: exp.status, body: bodyExpected },
      operator: 'assertSameResponse',
    })
  }
}
