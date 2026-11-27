import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { assertTypedConfirmation } from '../src/index.ts'

const PHRASE = 'delete tenant acme-7'

function errorOf(action: () => void): { code?: string; message: string; issues?: unknown; expose?: boolean } {
  try {
    action()
  } catch (error) {
    return error as { code?: string; message: string; issues?: unknown; expose?: boolean }
  }
  assert.fail('expected the confirmation to be refused')
}

describe('assertTypedConfirmation', () => {
  it('passes when the value equals the phrase', () => {
    assert.doesNotThrow(() => assertTypedConfirmation(PHRASE, PHRASE))
  })

  it('refuses a wrong, missing or non-string value with FCT_E042 and the pointer', () => {
    for (const actual of ['delete tenant acme-8', '', undefined, null, 7, { value: PHRASE }]) {
      const error = errorOf(() => assertTypedConfirmation(actual, PHRASE))
      assert.equal(error.code, 'FCT_E042')
      assert.equal(error.expose, true)
      assert.deepEqual(error.issues, [{ pointer: '#/confirmation', detail: 'does not match the required confirmation phrase' }])
    }
  })

  it('uses the field name in the pointer when one is given', () => {
    const error = errorOf(() => assertTypedConfirmation('nope', PHRASE, 'typed'))
    assert.deepEqual(error.issues, [{ pointer: '#/typed', detail: 'does not match the required confirmation phrase' }])
  })

  it('never puts the phrase in the error', () => {
    const error = errorOf(() => assertTypedConfirmation('nope', PHRASE))
    assert.equal(error.message.includes(PHRASE), false)
    assert.equal(JSON.stringify(error.issues).includes(PHRASE), false)
  })

  it('refuses an empty expected phrase instead of accepting anything', () => {
    assert.equal(errorOf(() => assertTypedConfirmation('', '')).code, 'FCT_E024')
    assert.equal(errorOf(() => assertTypedConfirmation('anything', '')).code, 'FCT_E024')
  })

  it('uses options.message in the thrown error and issue detail when provided', () => {
    const error = errorOf(() => assertTypedConfirmation('wrong', PHRASE, 'confirm', { message: 'Type the exact tenant phrase to proceed.' }))
    assert.equal(error.code, 'FCT_E042')
    assert.equal(error.expose, true)
    assert.equal(error.message, 'Type the exact tenant phrase to proceed.')
    assert.deepEqual(error.issues, [{ pointer: '#/confirm', detail: 'Type the exact tenant phrase to proceed.' }])
    assert.equal(error.message.includes(PHRASE), false)
  })
})
