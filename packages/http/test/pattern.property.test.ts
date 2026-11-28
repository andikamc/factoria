/**
 * Phase 0 spike: property-based tests for the router with fast-check.
 * Pass criterion: no failing property after the default run count; any failing seed found is kept
 * below as a fixed regression case.
 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import fc from 'fast-check'
import { isFactoriaError } from '@factoria-js/core'
import { compilePattern, matchPattern, splitPath } from '../src/pattern.ts'

/** Literal segments: anything but `/` and the characters patterns forbid. */
const literal = fc.string({ minLength: 1, maxLength: 12 }).filter((value) => !value.includes('/') && ![...value].some((char) => '()[]{}+?\\^$|*:'.includes(char)) && value !== '.' && value !== '..')
const name = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,8}$/).filter((value) => !['__proto__', 'constructor', 'prototype'].includes(value))
/** A path segment value as a client would send it: any text without `/`, `\` or NUL, never empty. */
const value = fc.string({ minLength: 1, maxLength: 20 }).filter((text) => ![...text].some((char) => char === '/' || char === '\\' || char === '\0') && text !== '.' && text !== '..')

/** Patterns of literals and uniquely named required params, plus the values that should match them. */
const routeCase = fc
  .array(fc.oneof(literal.map((text) => ({ kind: 'literal' as const, text })), name.map((text) => ({ kind: 'param' as const, text }))), { minLength: 0, maxLength: 6 })
  .map((segments) => {
    const seen = new Set<string>()
    return segments.filter((segment) => segment.kind === 'literal' || (!seen.has(segment.text) && seen.add(segment.text)))
  })
  .chain((segments) =>
    fc.tuple(fc.constant(segments), fc.array(value, { minLength: segments.length, maxLength: segments.length })),
  )

function isStableError(error: unknown, code: string): boolean {
  return isFactoriaError(error) && error.code === code
}

describe('router properties (fast-check)', () => {
  it('compilePattern never throws anything but FCT_E045, whatever the input', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 60 }), (input) => {
        try {
          compilePattern(input)
        } catch (error) {
          assert.ok(isStableError(error, 'FCT_E045'), `unexpected ${String(error)} for ${JSON.stringify(input)}`)
        }
      }),
    )
  })

  it('splitPath never throws anything but FCT_E047, whatever the input', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (input) => {
        try {
          splitPath(`/${input}`)
        } catch (error) {
          assert.ok(isStableError(error, 'FCT_E047'), `unexpected ${String(error)}`)
        }
      }),
    )
  })

  it('round trip: a path built from a pattern matches it and returns exactly the param values', () => {
    fc.assert(
      fc.property(routeCase, ([segments, values]) => {
        const pattern = `/${segments.map((segment) => (segment.kind === 'literal' ? segment.text : `:${segment.text}`)).join('/')}`
        const compiled = compilePattern(pattern)
        const path = segments.map((segment, index) => (segment.kind === 'literal' ? segment.text : (values[index] as string)))
        const encoded = `/${path.map((part) => encodeURIComponent(part)).join('/')}`
        const params = matchPattern(compiled, splitPath(encoded))
        assert.ok(params !== undefined, `${encoded} should match ${pattern}`)
        const expected = Object.fromEntries(segments.flatMap((segment, index) => (segment.kind === 'param' ? [[segment.text, values[index]]] : [])))
        assert.deepEqual({ ...params }, expected)
        assert.equal(Object.getPrototypeOf(params), null, 'params are prototype-less')
      }),
    )
  })

  it('a path with a different literal or an extra segment never matches', () => {
    fc.assert(
      fc.property(routeCase, value, ([segments, values], extra) => {
        const pattern = `/${segments.map((segment) => (segment.kind === 'literal' ? segment.text : `:${segment.text}`)).join('/')}`
        const compiled = compilePattern(pattern)
        const path = segments.map((segment, index) => (segment.kind === 'literal' ? segment.text : (values[index] as string)))
        assert.equal(matchPattern(compiled, [...path, extra]), undefined, 'one segment too many')
        const literalAt = segments.findIndex((segment) => segment.kind === 'literal')
        if (literalAt !== -1) {
          const changed = [...path]
          changed[literalAt] = `${changed[literalAt]}x`
          assert.equal(matchPattern(compiled, changed), undefined, 'literal mismatch')
        }
      }),
    )
  })

  it('a param value never smuggles a path separator or NUL past matchPattern', () => {
    fc.assert(
      fc.property(name, fc.string({ maxLength: 20 }), fc.constantFrom('/', '\\', '\0'), fc.string({ maxLength: 20 }), (param, head, bad, tail) => {
        const compiled = compilePattern(`/u/:${param}`)
        try {
          const params = matchPattern(compiled, ['u', `${head}${bad}${tail}`])
          assert.equal(params, undefined, 'must not match with an unsafe value')
        } catch (error) {
          assert.ok(isStableError(error, 'FCT_E047'))
        }
      }),
    )
  })

  it('a wildcard value never contains a . or .. segment', () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(value, fc.constantFrom('.', '..')), { minLength: 1, maxLength: 6 }), (parts) => {
        const compiled = compilePattern('/files/*path')
        try {
          const params = matchPattern(compiled, ['files', ...parts])
          if (params !== undefined) assert.ok(params.path!.split('/').every((part) => part !== '.' && part !== '..'))
        } catch (error) {
          assert.ok(isStableError(error, 'FCT_E047'))
          assert.ok(parts.some((part) => part === '.' || part === '..'))
        }
      }),
    )
  })

  it('reserved param names never become own keys that touch Object.prototype', () => {
    for (const reserved of ['__proto__', 'constructor', 'prototype']) {
      assert.throws(() => compilePattern(`/x/:${reserved}`), (error: unknown) => isStableError(error, 'FCT_E045'))
    }
  })
})
