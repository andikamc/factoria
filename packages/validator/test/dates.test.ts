import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { schema, toJsonSchema, ValidationError } from '../src/index.ts'

function issuesOf(run: () => unknown): readonly { message: string; path: readonly PropertyKey[] }[] {
  try {
    run()
  } catch (error) {
    if (error instanceof ValidationError) return error.issues
    throw error
  }
  assert.fail('expected a ValidationError')
}

describe('schema.dateOnly', () => {
  it('parses a real calendar date into a Temporal.PlainDate', () => {
    const value = schema.dateOnly().parse('2026-02-28')
    assert.ok(value instanceof Temporal.PlainDate)
    assert.ok(value.equals(Temporal.PlainDate.from('2026-02-28')))
  })

  it('refuses dates that do not exist, never clamping them', () => {
    for (const text of ['2026-02-31', '2026-13-01']) {
      assert.equal(schema.dateOnly().safeParse(text).issues?.length, 1, text)
    }
  })

  it('refuses any shape other than YYYY-MM-DD, numbers and null', () => {
    for (const input of ['26-01-01', '2026-1-1', '2026-01-01T00:00', 20260101, null]) {
      assert.equal(schema.dateOnly().safeParse(input).issues?.length, 1, String(input))
    }
  })

  it('supports optional, nullable and default like the other leaf schemas', () => {
    assert.equal(schema.dateOnly().optional().parse(undefined), undefined)
    assert.equal(schema.dateOnly().nullable().parse(null), null)
    assert.ok(schema.dateOnly().default(() => Temporal.PlainDate.from('2026-01-01')).parse(undefined) instanceof Temporal.PlainDate)
  })

  it('exposes a JSON Schema date format', () => {
    assert.deepEqual(toJsonSchema(schema.dateOnly()), { type: 'string', format: 'date' })
  })
})

describe('schema.dateRange', () => {
  const range = schema.dateRange()

  it('accepts a valid range and returns two PlainDates', () => {
    const value = range.parse({ from: '2026-01-01', to: '2026-01-31' })
    assert.ok(value.from.equals(Temporal.PlainDate.from('2026-01-01')))
    assert.ok(value.to.equals(Temporal.PlainDate.from('2026-01-31')))
  })

  it('accepts a single-day range where from equals to', () => {
    assert.ok(range.safeParse({ from: '2026-05-05', to: '2026-05-05' }).issues === undefined)
  })

  it('reports an invalid from at the from pointer', () => {
    const issues = issuesOf(() => range.parse({ from: '2026-02-31', to: '2026-03-01' }))
    assert.deepEqual(issues.map((issue) => issue.path), [['from']])
  })

  it('reports an invalid to at the to pointer', () => {
    const issues = issuesOf(() => range.parse({ from: '2026-01-01', to: '2026-13-01' }))
    assert.deepEqual(issues.map((issue) => issue.path), [['to']])
  })

  it('reports both invalid dates at their own pointers', () => {
    const issues = issuesOf(() => range.parse({ from: 'x', to: 'y' }))
    assert.deepEqual(issues.map((issue) => issue.path), [['from'], ['to']])
  })

  it('refuses from after to at the from pointer', () => {
    const issues = issuesOf(() => range.parse({ from: '2026-03-01', to: '2026-02-01' }))
    assert.deepEqual(issues.map((issue) => issue.path), [['from']])
  })

  it('accepts exactly maxDays inclusive and refuses one more', () => {
    const limited = schema.dateRange({ maxDays: 7 })
    assert.ok(limited.safeParse({ from: '2026-01-01', to: '2026-01-07' }).issues === undefined)
    const issues = issuesOf(() => limited.parse({ from: '2026-01-01', to: '2026-01-08' }))
    assert.deepEqual(issues.map((issue) => issue.path), [['to']])
  })

  it('refuses a non-integer or non-positive maxDays at construction', () => {
    for (const maxDays of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => schema.dateRange({ maxDays }), RangeError, String(maxDays))
    }
  })

  it('defaults to the last defaultDays ending today when both ends are absent', () => {
    const today = Temporal.PlainDate.from('2026-03-05')
    const defaulted = schema.dateRange({ maxDays: 31, defaultDays: 7, today })

    const fromEmpty = defaulted.parse({})
    assert.equal(fromEmpty.from.toString(), '2026-02-27')
    assert.equal(fromEmpty.to.toString(), '2026-03-05')

    const fromUndefined = defaulted.parse(undefined)
    assert.equal(fromUndefined.from.toString(), '2026-02-27')
    assert.equal(fromUndefined.to.toString(), '2026-03-05')

    const wrapper = schema.object({ window: defaulted })
    const wrapped = wrapper.parse({})
    assert.equal(wrapped.window.from.toString(), '2026-02-27')
    assert.equal(wrapped.window.to.toString(), '2026-03-05')

    const oneDay = schema.dateRange({ defaultDays: 1, today: () => today }).parse({})
    assert.equal(oneDay.from.toString(), '2026-03-05')
    assert.equal(oneDay.to.toString(), '2026-03-05')

    // JSON Schema omits required when defaultDays allows an empty object, without baking today's date in.
    const json = toJsonSchema(defaulted)
    assert.equal(json.required, undefined)
    assert.equal(json.default, undefined)
  })

  it('does not trigger defaultDays when only one bound is given', () => {
    const today = Temporal.PlainDate.from('2026-03-05')
    const defaulted = schema.dateRange({ defaultDays: 7, today })
    assert.deepEqual(issuesOf(() => defaulted.parse({ from: '2026-03-01' })).map((issue) => issue.path), [['to']])
    assert.deepEqual(issuesOf(() => defaulted.parse({ to: '2026-03-05' })).map((issue) => issue.path), [['from']])
    const explicit = defaulted.parse({ from: '2026-02-01', to: '2026-02-10' })
    assert.equal(explicit.from.toString(), '2026-02-01')
    assert.equal(explicit.to.toString(), '2026-02-10')
  })

  it('refuses invalid defaultDays or defaultDays exceeding maxDays at construction', () => {
    for (const defaultDays of [0, -2, 1.5, Number.NaN]) {
      assert.throws(() => schema.dateRange({ defaultDays }), RangeError, String(defaultDays))
    }
    assert.throws(() => schema.dateRange({ maxDays: 7, defaultDays: 8 }), RangeError)
  })
})
