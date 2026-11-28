import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { shouldReportError } from '../src/index.ts'

/** Shaped like the `ValidationError` of @factoria-js/validator; sentry has no validator dependency. */
class FakeValidationError extends Error {
  readonly issues: readonly { readonly message: string; readonly path: readonly PropertyKey[] }[]
  constructor() {
    super('fake')
    this.name = 'ValidationError'
    this.issues = [{ message: 'Required', path: ['email'] }]
  }
}

describe('shouldReportError for validation failures', () => {
  it('does not report a ValidationError (422), and reports a plain Error (500)', () => {
    assert.equal(shouldReportError(new FakeValidationError()), false)
    assert.equal(shouldReportError(new Error('boom')), true)
  })
})
