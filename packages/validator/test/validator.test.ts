import assert from 'node:assert/strict'
import test from 'node:test'
import type { StandardSchemaV1 } from '@factoria-js/core'
import { schema, ValidationError } from '../src/index.ts'

/** Copies an output into ordinary objects so `deepStrictEqual` ignores the null prototype. */
function plain<T>(value: T): T {
  if (Array.isArray(value)) return value.map((entry) => plain(entry)) as T
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, plain(entry)])) as T
  }
  return value
}

test('string: happy path and failures', () => {
  const name = schema.string().min(2).max(5)

  assert.equal(name.parse('ada'), 'ada')
  assert.equal(name.safeParse('a').issues?.[0]?.message, 'Must be at least 2 characters')
  assert.equal(name.safeParse('toolong').issues?.[0]?.message, 'Must be at most 5 characters')
  assert.deepEqual(schema.string().parse('x'), 'x')
  assert.equal(schema.string().safeParse(1).issues?.[0]?.message, 'Expected string')
  assert.equal(schema.string().length(3).safeParse('abcd').issues?.[0]?.message, 'Must be exactly 3 characters')
})

test('string: email, url, uuid, regex', () => {
  assert.equal(schema.string().email().parse('a.b@example.com'), 'a.b@example.com')
  assert.equal(schema.string().email().safeParse('nope').issues?.[0]?.message, 'Invalid email address')
  assert.equal(schema.string().email().safeParse('a@b').issues?.[0]?.message, 'Invalid email address')
  assert.equal(schema.string().email().safeParse('a b@example.com').issues?.[0]?.message, 'Invalid email address')

  assert.equal(schema.string().url().parse('https://example.com/x'), 'https://example.com/x')
  assert.equal(schema.string().url().safeParse('ftp://example.com').issues?.[0]?.message, 'Invalid URL')
  assert.equal(schema.string().url().safeParse('not a url').issues?.[0]?.message, 'Invalid URL')

  assert.equal(schema.string().uuid().parse('550e8400-e29b-41d4-a716-446655440000'), '550e8400-e29b-41d4-a716-446655440000')
  assert.equal(schema.string().uuid().parse('00000000-0000-0000-0000-000000000000'), '00000000-0000-0000-0000-000000000000')
  assert.equal(schema.string().uuid().safeParse('550e8400e29b41d4a716446655440000').issues?.[0]?.message, 'Invalid UUID')

  assert.equal(schema.string().regex(/^[a-z]+$/).parse('abc'), 'abc')
  assert.equal(schema.string().regex(/^[a-z]+$/).safeParse('ABC').issues?.[0]?.message, 'Invalid format')
  assert.equal(schema.string().regex(/^[a-z]+$/, 'Letters only').safeParse('1').issues?.[0]?.message, 'Letters only')
})

test('string: trim and toLowerCase run before checks', () => {
  assert.equal(schema.string().trim().parse('  ab  '), 'ab')
  assert.equal(schema.string().trim().min(2).parse('  ab  '), 'ab')
  assert.equal(schema.string().trim().toLowerCase().parse('  ABC '), 'abc')
  assert.equal(schema.string().trim().min(3).safeParse('  ab  ').issues?.[0]?.message, 'Must be at least 3 characters')
})

test('number: happy path, failures and checks', () => {
  const age = schema.number().int().min(0).max(150)

  assert.equal(age.parse(30), 30)
  assert.equal(age.safeParse('30').issues?.[0]?.message, 'Expected number')
  assert.equal(age.safeParse(Number.NaN).issues?.[0]?.message, 'Expected number')
  assert.equal(age.safeParse(Number.POSITIVE_INFINITY).issues?.[0]?.message, 'Expected number')
  assert.equal(schema.number().int().safeParse(1.5).issues?.[0]?.message, 'Must be an integer')
  assert.equal(schema.number().min(2).safeParse(1).issues?.[0]?.message, 'Must be at least 2')
  assert.equal(schema.number().max(2).safeParse(3).issues?.[0]?.message, 'Must be at most 2')
  assert.equal(schema.number().positive().safeParse(0).issues?.[0]?.message, 'Must be positive')
})

test('coerceNumber: numeric strings become numbers, junk is rejected', () => {
  const page = schema.coerceNumber().int().positive()

  assert.equal(page.parse('3'), 3)
  assert.equal(page.parse(3), 3)
  assert.equal(page.parse(' 4 '), 4)
  assert.equal(page.safeParse('').issues?.[0]?.message, 'Expected number')
  assert.equal(page.safeParse('   ').issues?.[0]?.message, 'Expected number')
  assert.equal(page.safeParse('abc').issues?.[0]?.message, 'Expected number')
  assert.equal(page.safeParse('Infinity').issues?.[0]?.message, 'Expected number')
  assert.equal(page.safeParse(Number.NaN).issues?.[0]?.message, 'Expected number')
  assert.equal(page.safeParse('0').issues?.[0]?.message, 'Must be positive')
  assert.equal(page.safeParse('1.5').issues?.[0]?.message, 'Must be an integer')
})

test('boolean and coerceBoolean', () => {
  assert.equal(schema.boolean().parse(false), false)
  assert.equal(schema.boolean().safeParse('true').issues?.[0]?.message, 'Expected boolean')

  const flag = schema.coerceBoolean()
  assert.equal(flag.parse(true), true)
  assert.equal(flag.parse('true'), true)
  assert.equal(flag.parse('1'), true)
  assert.equal(flag.parse('false'), false)
  assert.equal(flag.parse('0'), false)
  assert.equal(flag.safeParse('yes').issues?.[0]?.message, 'Expected boolean')
})

test('literal and enum', () => {
  assert.equal(schema.literal('a').parse('a'), 'a')
  assert.equal(schema.literal(1).safeParse(2).issues?.[0]?.message, 'Expected 1')
  assert.equal(schema.literal(null).parse(null), null)

  const role = schema.enum(['admin', 'user'])
  assert.equal(role.parse('admin'), 'admin')
  assert.equal(role.safeParse('guest').issues?.[0]?.message, 'Expected one of: admin, user')
  assert.equal(role.safeParse(1).issues?.[0]?.message, 'Expected one of: admin, user')
})

test('array: per-item issues with numeric paths', () => {
  const tags = schema.array(schema.string().min(2)).min(1).max(3)

  assert.deepEqual(tags.parse(['ab', 'cd']), ['ab', 'cd'])
  assert.equal(tags.safeParse([]).issues?.[0]?.message, 'Must have at least 1 items')
  assert.equal(
    schema.array(schema.string()).max(3).safeParse(['a', 'b', 'c', 'd']).issues?.[0]?.message,
    'Must have at most 3 items',
  )
  assert.equal(schema.array(schema.number()).safeParse('no').issues?.[0]?.message, 'Expected array')

  const issues = schema.array(schema.string()).safeParse(['ok', 2]).issues ?? []
  assert.equal(issues.length, 1)
  assert.deepEqual(issues[0]?.path, [1])
  assert.equal(issues[0]?.message, 'Expected string')
})

test('object: nested paths and multi-issue collection', () => {
  const user = schema.object({
    name: schema.string().min(2),
    address: schema.object({ city: schema.string(), zip: schema.string().length(5) }),
  })

  assert.deepEqual(plain(user.parse({ name: 'Ada', address: { city: 'London', zip: '12345' } })), {
    name: 'Ada',
    address: { city: 'London', zip: '12345' },
  })

  const result = user.safeParse({ name: 'A', address: { city: 1, zip: '123' } })
  assert.ok(result.issues, 'expected issues')

  const byPath = new Map(result.issues.map((issue) => [(issue.path ?? []).join('.'), issue.message]))
  assert.equal(byPath.get('name'), 'Must be at least 2 characters')
  assert.equal(byPath.get('address.city'), 'Expected string')
  assert.equal(byPath.get('address.zip'), 'Must be exactly 5 characters')
  assert.equal(result.issues.length, 3)
})

test('object: type mismatch stops that node but not its siblings', () => {
  const shape = schema.object({ a: schema.object({ b: schema.string() }), c: schema.string() })
  const issues = shape.safeParse({ a: 'not-an-object', c: 1 }).issues ?? []

  assert.equal(issues.length, 2)
  assert.deepEqual(issues.map((issue) => issue.path), [['a'], ['c']])
  assert.equal(issues[0]?.message, 'Expected object')
})

test('object: ValidationError lists every path and message', () => {
  const user = schema.object({ name: schema.string(), age: schema.number() })

  assert.throws(
    () => user.parse({ name: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof ValidationError)
      assert.equal(error.message.split('\n').length, 2)
      assert.match(error.message, /^name: Expected string$/m)
      assert.match(error.message, /^age: Required$/m)
      assert.deepEqual(error.issues.map((issue) => issue.path), [['name'], ['age']])
      return true
    },
  )
})

test('object: strip, strict and passthrough', () => {
  const base = { name: schema.string() }

  const stripped = schema.object(base).parse({ name: 'Ada', passwordHash: 'secret' })
  assert.deepEqual(Object.keys(stripped), ['name'])

  const issues = schema.object(base).strict().safeParse({ name: 'Ada', extra: 1 }).issues ?? []
  assert.equal(issues[0]?.message, 'Unknown key')
  assert.deepEqual(issues[0]?.path, ['extra'])

  const passed = schema.object(base).passthrough().parse({ name: 'Ada', extra: 1 })
  assert.equal((passed as Record<string, unknown>).extra, 1)
  assert.deepEqual(Object.keys(passed), ['name', 'extra'])
})

test('object: response schema strips passwordHash by default', () => {
  const user = schema.object({ id: schema.string(), name: schema.string(), passwordHash: schema.string() })
  const response = user.omit('passwordHash')
  const parsed = response.parse({ id: '1', name: 'Ada', passwordHash: 'secret' }) as Record<string, unknown>

  assert.equal(parsed.passwordHash, undefined)
  assert.deepEqual(Object.keys(parsed), ['id', 'name'])
})

test('object: optional, default and required keys', () => {
  const settings = schema.object({
    name: schema.string(),
    nickname: schema.string().optional(),
    theme: schema.string().default('light'),
    created: schema.string().default(() => 'from-factory'),
  })

  const parsed = settings.parse({ name: 'Ada' }) as Record<string, unknown>
  assert.equal(parsed.nickname, undefined)
  assert.equal(Object.hasOwn(parsed, 'nickname'), false)
  assert.equal(parsed.theme, 'light')
  assert.equal(parsed.created, 'from-factory')

  const issues = schema.object({ name: schema.string() }).safeParse({}).issues ?? []
  assert.equal(issues[0]?.message, 'Required')
  assert.deepEqual(issues[0]?.path, ['name'])

  // An explicit `undefined` is the same as absent for an optional key.
  assert.equal(Object.hasOwn(settings.parse({ name: 'A', nickname: undefined }), 'nickname'), true)
})

test('object: extend, pick, omit and partial', () => {
  const base = schema.object({ a: schema.string(), b: schema.number() })

  assert.deepEqual(plain(base.extend({ c: schema.boolean() }).parse({ a: 'x', b: 1, c: true })), {
    a: 'x',
    b: 1,
    c: true,
  })
  assert.deepEqual(plain(base.pick('a').parse({ a: 'x', b: 2 })), { a: 'x' })
  assert.deepEqual(plain(base.omit('a').parse({ a: 'x', b: 2 })), { b: 2 })
  assert.deepEqual(plain(base.partial().parse({})), {})
})

test('prototype pollution: passthrough never copies or inherits dangerous keys', () => {
  const polluted = JSON.parse('{"__proto__":{"polluted":1}}') as Record<string, unknown>
  assert.equal(({} as Record<string, unknown>).polluted, undefined)

  const parsed = schema.object({}).passthrough().parse(polluted) as Record<string, unknown>

  assert.equal(({} as Record<string, unknown>).polluted, undefined)
  assert.equal(Object.getPrototypeOf(parsed), null)
  assert.equal(Object.hasOwn(parsed, '__proto__'), false)
  assert.deepEqual(Object.keys(parsed), [])
})

test('prototype pollution: shape, record and strip stay safe', () => {
  const payload = JSON.parse('{"__proto__":{"polluted":1},"constructor":{"prototype":{"x":1}},"ok":"fine"}')

  const stripped = schema.object({ ok: schema.string() }).parse(payload) as Record<string, unknown>
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
  assert.equal(Object.getPrototypeOf(stripped), null)
  assert.equal(stripped.ok, 'fine')
  assert.deepEqual(Object.keys(stripped), ['ok'])

  const recorded = schema.record(schema.number()).parse(JSON.parse('{"__proto__":1,"a":1}')) as Record<string, unknown>
  assert.equal(Object.getPrototypeOf(recorded), null)
  assert.equal(Object.hasOwn(recorded, '__proto__'), false)
  assert.deepEqual(Object.keys(recorded), ['a'])
})

test('object output is prototype-less', () => {
  const parsed = schema.object({ a: schema.string() }).parse({ a: 'x' })
  assert.equal(Object.getPrototypeOf(parsed), null)
  assert.equal((parsed as Record<string, unknown>).toString, undefined)
})

test('union: first matching member wins', () => {
  const id = schema.union([schema.string(), schema.coerceNumber()])

  assert.equal(id.parse('42'), '42')
  assert.equal(id.parse(42), 42)
  const issues = id.safeParse(true).issues ?? []
  assert.equal(issues[0]?.message, 'No union member matched')
  assert.deepEqual(issues[0]?.path, [])
})

test('record: validates every value with its key in the path', () => {
  const counts = schema.record(schema.number().int())

  assert.deepEqual(plain(counts.parse({ a: 1, b: 2 })), { a: 1, b: 2 })
  const issues = counts.safeParse({ a: 1, b: 'x' }).issues ?? []
  assert.equal(issues.length, 1)
  assert.deepEqual(issues[0]?.path, ['b'])
  assert.equal(issues[0]?.message, 'Expected number')
  assert.equal(schema.record(schema.number()).safeParse([]).issues?.[0]?.message, 'Expected object')
})

test('unknown passes any value through', () => {
  const anything = schema.unknown()
  assert.equal(anything.parse(42), 42)
  assert.equal(anything.parse(null), null)
})

test('refine, transform and defaults compose', () => {
  const even = schema.number().refine((value) => value % 2 === 0, 'Must be even')
  assert.equal(even.parse(2), 2)
  assert.equal(even.safeParse(3).issues?.[0]?.message, 'Must be even')

  const trimmed = schema.string().trim().transform((value) => value.length)
  assert.equal(trimmed.parse('  abc '), 3)

  // A transform after a failing check never runs.
  const guarded = schema.string().min(3).transform((value) => value.toUpperCase())
  assert.equal(guarded.safeParse('ab').issues?.[0]?.message, 'Must be at least 3 characters')

  assert.equal(schema.string().default('fallback').parse(undefined), 'fallback')
  assert.equal(schema.number().transform((value) => `${value}!`).parse(7), '7!')
})

test('optional and nullable accept the extra types', () => {
  assert.equal(schema.string().optional().parse(undefined), undefined)
  assert.equal(schema.string().nullable().parse(null), null)
  assert.equal(schema.string().nullable().optional().parse(null), null)
  assert.equal(schema.string().safeParse(null).issues?.[0]?.message, 'Expected string')
})

test('modifiers are immutable', () => {
  const base = schema.string()
  const min = base.min(3)

  assert.equal(base.parse('a'), 'a')
  assert.equal(min.safeParse('a').issues?.[0]?.message, 'Must be at least 3 characters')

  const object = schema.object({ a: schema.string() })
  object.strict()
  assert.equal(object.safeParse({ a: 'x', b: 1 }).issues, undefined)
})

test('~standard descriptor is factoria v1 and validates synchronously', () => {
  const name = schema.string()

  assert.equal(name['~standard'].vendor, 'factoria')
  assert.equal(name['~standard'].version, 1)
  assert.equal(name.kind, 'string')

  const result = name['~standard'].validate('ok')
  assert.equal(result instanceof Promise, false)
  assert.deepEqual(result, { value: 'ok' })

  const failed = schema.number()['~standard'].validate('no')
  assert.equal(failed instanceof Promise, false)
  assert.ok('issues' in failed)
})

test('foreign Standard Schema members are accepted', () => {
  const foreign = {
    '~standard': {
      version: 1,
      vendor: 'other',
      validate: (value: unknown) =>
        typeof value === 'string' ? { value: value.toUpperCase() } : { issues: [{ message: 'Expected string' }] },
    },
  } satisfies StandardSchemaV1

  const wrapped = schema.object({ label: foreign })
  assert.equal(plain(wrapped.parse({ label: 'x' })).label, 'X')

  const issues = wrapped.safeParse({ label: 1 }).issues ?? []
  assert.deepEqual(issues[0]?.path, ['label'])
  assert.equal(issues[0]?.message, 'Expected string')

  // `partial()` keeps a foreign member instead of dropping the field.
  assert.deepEqual(Object.keys(schema.object({ label: foreign }).partial().shape), ['label'])
  assert.equal(schema.union([foreign, schema.coerceNumber()]).parse('9'), '9')
})

test('safeParse never throws', () => {
  const result = schema.object({ a: schema.string() }).safeParse(null)
  assert.ok(result.issues)
  assert.equal(result.issues[0]?.message, 'Expected object')
})

const emptyObjToUndef = (v: unknown) =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 0 ? undefined : v

test('preprocess transforms raw input before inner validation', () => {
  const filter = schema.preprocess(emptyObjToUndef, schema.object({ q: schema.string().min(1) }).optional())

  assert.equal(filter.parse({}), undefined)
  assert.equal(filter.parse(undefined), undefined)
  assert.deepEqual(plain(filter.parse({ q: 'hi' })), { q: 'hi' })
  assert.deepEqual(filter.safeParse({ q: '' }).issues?.[0]?.path, ['q'])

  const parent = schema.object({ filter })
  assert.deepEqual(plain(parent.parse({})), {})
  assert.equal(parent.parse({ filter: {} }).filter, undefined)

  const coerced = schema.preprocess((v) => (v === undefined ? 'fallback' : String(v)), schema.string())
  assert.equal(coerced.parse(undefined), 'fallback')
  assert.equal(coerced.parse(42), '42')

  const outerOptional = schema.preprocess((v) => Number(v), schema.number()).optional()
  assert.equal(outerOptional.parse(undefined), undefined)
  assert.equal(outerOptional.parse('12'), 12)
})

test('record(keySchema, valueSchema) validates and transforms keys safely', () => {
  const scores = schema.record(schema.string().trim().toLowerCase().min(2), schema.number().int())
  assert.deepEqual(plain(scores.parse({ ' Alice ': 10, BOB: 20 })), { alice: 10, bob: 20 })

  const badKey = scores.safeParse({ a: 1, ok: 'nope' })
  assert.equal(badKey.issues?.length, 2)
  assert.deepEqual(badKey.issues?.map((issue) => issue.path), [['a'], ['ok']])

  const enumMap = schema.record(schema.enum(['read', 'write']), schema.boolean())
  assert.deepEqual(plain(enumMap.parse({ read: true })), { read: true })
  assert.equal(enumMap.safeParse({ admin: true }).issues?.[0]?.path?.[0], 'admin')

  const polluted = schema.record(schema.string().transform(() => '__proto__'), schema.number()).parse({ safe: 1 })
  assert.equal(Object.getPrototypeOf(polluted), null)
  assert.deepEqual(Object.keys(polluted), [])
})
