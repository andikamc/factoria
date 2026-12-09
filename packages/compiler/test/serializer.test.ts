import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { compileSchemaSerializer, createSchemaSerializer } from '../src/index.ts'
import type { JsonSchemaNode } from '../src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'fct-serializer-'))
after(() => rmSync(root, { recursive: true, force: true }))

let counter = 0
/** Writes the generated module to a temp `.mjs` file and loads its export. */
async function loadGenerated<T>(schema: JsonSchemaNode, exportName = 'serialize'): Promise<(value: T) => string> {
  const path = join(root, `gen-${counter++}.mjs`)
  writeFileSync(path, compileSchemaSerializer(schema, exportName))
  const mod = (await import(path)) as Record<string, (value: T) => string>
  return mod[exportName]!
}

/** Checks the closure and the generated module both produce exactly what `JSON.stringify` produces. */
async function assertMatches(schema: JsonSchemaNode, value: unknown): Promise<void> {
  const expected = JSON.stringify(value)
  assert.equal(createSchemaSerializer(schema)(value), expected)
  assert.equal((await loadGenerated(schema))(value), expected)
}

const USER: JsonSchemaNode = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    name: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    address: {
      type: 'object',
      properties: { city: { type: 'string' }, zip: { type: ['string', 'null'] } },
    },
  },
}

describe('createSchemaSerializer', () => {
  it('matches JSON.stringify for nested objects and arrays', async () => {
    await assertMatches(USER, { id: 7, name: 'Ada', tags: ['x', 'y'], address: { city: 'Jakarta', zip: '10110' } })
  })

  it('omits undefined object fields and writes undefined array items as null', async () => {
    const value = { id: 1, name: undefined, tags: ['a', undefined, 'b'], address: { city: 'Bali', zip: undefined } }
    await assertMatches(USER, value)
    assert.equal(createSchemaSerializer(USER)(value), JSON.stringify({ id: 1, tags: ['a', null, 'b'], address: { city: 'Bali' } }))
  })

  it('writes null for nullable fields and honours type unions', async () => {
    await assertMatches(USER, { id: 1, name: 'n', tags: [], address: { city: 'c', zip: null } })
  })

  it('encodes NaN and Infinity as null', async () => {
    const schema: JsonSchemaNode = { type: 'object', properties: { a: { type: 'number' }, b: { type: 'integer' } } }
    await assertMatches(schema, { a: Number.NaN, b: Number.POSITIVE_INFINITY })
    await assertMatches(schema, { a: -0.5, b: 1e21 })
  })

  it('drops extra keys when additionalProperties is false and keeps them otherwise', async () => {
    const closed: JsonSchemaNode = { type: 'object', properties: { id: { type: 'integer' } }, additionalProperties: false }
    const open: JsonSchemaNode = { type: 'object', properties: { id: { type: 'integer' } }, additionalProperties: true }
    const value = { id: 3, extra: 'kept?', nested: { a: [1, 2] } }
    assert.equal(createSchemaSerializer(closed)(value), '{"id":3}')
    assert.equal(createSchemaSerializer(open)(value), JSON.stringify(value))
    assert.equal((await loadGenerated(closed))(value), '{"id":3}')
    assert.equal((await loadGenerated(open))(value), JSON.stringify(value))
  })

  it('encodes extra keys with an additionalProperties schema', async () => {
    const schema: JsonSchemaNode = { type: 'object', properties: { id: { type: 'integer' } }, additionalProperties: { type: 'string' } }
    await assertMatches(schema, { id: 1, label: 'ok' })
  })

  it('serializes Date values inside string fields as ISO text', async () => {
    const when = new Date('2026-12-06T06:35:29.000Z')
    const schema: JsonSchemaNode = { type: 'object', properties: { at: { type: 'string' } } }
    await assertMatches(schema, { at: when })
  })

  it('picks an anyOf branch by runtime type and falls back to JSON.stringify', async () => {
    const schema: JsonSchemaNode = { anyOf: [{ type: 'integer' }, { type: 'string' }] }
    await assertMatches(schema, 42)
    await assertMatches(schema, 'text')
    await assertMatches(schema, true)
  })

  it('handles oneOf the same way as anyOf', async () => {
    const schema: JsonSchemaNode = { oneOf: [{ type: 'boolean' }, { type: 'array', items: { type: 'number' } }] }
    await assertMatches(schema, false)
    await assertMatches(schema, [1, 2.5])
  })

  it('escapes quotes, backslashes, newlines, control characters, emoji and lone surrogates like JSON.stringify', async () => {
    const schema: JsonSchemaNode = { type: 'string' }
    const samples = ['plain', 'say "hi"', 'back\\slash', 'line\nbreak\ttab', '\u0001\u001f', 'emoji 😀 ünïcode', 'lone \ud800 surrogate', '\u2028 separator']
    for (const sample of samples) await assertMatches(schema, sample)
  })

  it('keeps the serializer output stable across repeated calls', () => {
    const serialize = createSchemaSerializer(USER)
    const value = { id: 1, name: 'x', tags: ['a'], address: { city: 'c' } }
    assert.equal(serialize(value), serialize(value))
  })
})

describe('compileSchemaSerializer', () => {
  it('emits an ES module that exports the named serializer with no eval or new Function', () => {
    const source = compileSchemaSerializer(USER, 'toUser')
    assert.match(source, /export function toUser\(value\)/)
    assert.doesNotMatch(source, /\beval\s*\(/)
    assert.doesNotMatch(source, /new Function/)
  })

  it('uses the default export name serialize', async () => {
    const generated = await loadGenerated<unknown>({ type: 'integer' })
    assert.equal(generated(5), '5')
  })

  it('rejects an export name that is not a valid identifier with FCT_E098', () => {
    for (const bad of ['1abc', 'has-dash', 'a b', '', 'default-x']) {
      assert.throws(() => compileSchemaSerializer(USER, bad), { code: 'FCT_E098' })
    }
  })
})
