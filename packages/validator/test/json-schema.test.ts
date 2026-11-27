import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { schema, toJsonSchema } from '../src/index.ts'

test('toJsonSchema describes validator schemas as JSON Schema 2020-12', () => {
  const User = schema.object({
    name: schema.string().min(2).max(80),
    email: schema.string().email(),
    age: schema.number().int().min(0).optional(),
    role: schema.enum(['admin', 'user']).default('user'),
    tags: schema.array(schema.string()).max(5),
    nickname: schema.string().nullable(),
    id: schema.union([schema.string().uuid(), schema.number().int()]),
    kind: schema.literal('person'),
  })
  assert.deepEqual(toJsonSchema(User), {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 2, maxLength: 80 },
      email: { type: 'string', format: 'email' },
      age: { type: 'integer', minimum: 0 },
      role: { enum: ['admin', 'user'], default: 'user' },
      tags: { type: 'array', items: { type: 'string' }, maxItems: 5 },
      nickname: { type: ['string', 'null'] },
      id: { anyOf: [{ type: 'string', format: 'uuid' }, { type: 'integer' }] },
      kind: { const: 'person' },
    },
    required: ['name', 'email', 'tags', 'nickname', 'id', 'kind'],
    additionalProperties: false,
  })
})

test('describe() attaches description to every schema kind without mutating the original', () => {
  const base = schema.string().min(2)
  const described = base.describe('Display name')
  assert.deepEqual(toJsonSchema(base), { type: 'string', minLength: 2 })
  assert.deepEqual(toJsonSchema(described), { type: 'string', minLength: 2, description: 'Display name' })

  assert.deepEqual(toJsonSchema(schema.number().int().describe('Count')), { type: 'integer', description: 'Count' })
  assert.deepEqual(toJsonSchema(schema.boolean().describe('Active')), { type: 'boolean', description: 'Active' })
  assert.deepEqual(toJsonSchema(schema.literal('ok').describe('Status')), { const: 'ok', description: 'Status' })
  assert.deepEqual(toJsonSchema(schema.enum(['a', 'b']).describe('Choice').nullable()), {
    anyOf: [{ enum: ['a', 'b'] }, { type: 'null' }],
    description: 'Choice',
  })
  assert.deepEqual(toJsonSchema(schema.string().describe('Nick').nullable()), {
    type: ['string', 'null'],
    description: 'Nick',
  })
  assert.deepEqual(toJsonSchema(schema.record(schema.string().min(1), schema.number()).describe('Scores')), {
    type: 'object',
    propertyNames: { type: 'string', minLength: 1 },
    additionalProperties: { type: 'number' },
    description: 'Scores',
  })
  assert.deepEqual(
    toJsonSchema(
      schema
        .preprocess((v) => v, schema.object({ a: schema.string() }).optional())
        .describe('Optional filter'),
    ),
    {
      type: 'object',
      properties: { a: { type: 'string' } },
      required: ['a'],
      additionalProperties: false,
      description: 'Optional filter',
    },
  )
})

test('toJsonSchema emits $ref for schemas registered in definitions and supports inlineRoot', () => {
  const Address = schema.object({ city: schema.string() }).describe('Mailing address')
  const User = schema.object({
    name: schema.string(),
    billing: Address,
    shipping: Address.optional(),
  })
  const definitions = new Map<typeof Address | typeof User, string>([
    [Address, 'Address'],
    [User, 'User'],
  ])

  assert.deepEqual(toJsonSchema(User, { definitions }), { $ref: '#/components/schemas/User' })
  assert.deepEqual(toJsonSchema(User, { definitions, refPrefix: '#/$defs/' }), { $ref: '#/$defs/User' })
  assert.deepEqual(toJsonSchema(User, { definitions, inlineRoot: true }), {
    type: 'object',
    properties: {
      name: { type: 'string' },
      billing: { $ref: '#/components/schemas/Address' },
      shipping: { $ref: '#/components/schemas/Address' },
    },
    required: ['name', 'billing'],
    additionalProperties: false,
  })
})
