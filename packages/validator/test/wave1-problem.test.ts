import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { toProblemDetails } from '@factoria-js/core'
import { schema } from '../src/index.ts'

describe('a thrown validator ValidationError', () => {
  it('is answered as 422 FCT_E042 with a JSON Pointer per issue', () => {
    const user = schema.object({ email: schema.string().email(), items: schema.array(schema.object({ qty: schema.number() })) })
    let thrown: unknown
    try {
      user.parse({ email: 'nope', items: [{ qty: 'x' }] })
    } catch (error) {
      thrown = error
    }
    const problem = toProblemDetails(thrown, { requestId: 'req-1' })
    assert.equal(problem.status, 422)
    assert.equal(problem.code, 'FCT_E042')
    assert.equal(problem.requestId, 'req-1')
    assert.ok(problem.errors !== undefined && problem.errors.length >= 2)
    const pointers = problem.errors?.map((issue) => issue.pointer)
    assert.ok(pointers?.includes('#/email'), `pointers: ${String(pointers)}`)
    assert.ok(pointers?.includes('#/items/0/qty'), `pointers: ${String(pointers)}`)
  })
})
