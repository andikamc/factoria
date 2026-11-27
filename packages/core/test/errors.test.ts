import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ERROR_CODES, FactoriaError, errorFields, explain, isFactoriaError, pluginError, toProblemDetails } from '../src/index.ts'

describe('errors', () => {
  it('maps a FactoriaError to Problem Details from ERROR_CODES', () => {
    const error = new FactoriaError('FCT_E040', 'No route for /x')
    assert.equal(error.status, 404)
    assert.deepEqual(error.toProblem('req-1'), {
      type: 'urn:factoria:error:FCT_E040',
      title: ERROR_CODES.FCT_E040.title,
      status: 404,
      code: 'FCT_E040',
      detail: 'No route for /x',
      requestId: 'req-1',
    })
  })

  it('hides the detail of 5xx errors unless expose is true', () => {
    assert.equal(new FactoriaError('FCT_E010', 'secret path').toProblem().detail, undefined)
    assert.equal(new FactoriaError('FCT_E010', 'safe', { expose: true }).toProblem().detail, 'safe')
    assert.equal(new FactoriaError('FCT_E010', 'x', { status: 400 }).toProblem().detail, 'x')
  })

  it('lists validation issues', () => {
    const issues = [{ pointer: '#/body/email', detail: 'Invalid email' }]
    const problem = new FactoriaError('FCT_E042', 'Validation failed', { issues }).toProblem()
    assert.equal(problem.status, 422)
    assert.deepEqual(problem.errors, issues)
  })

  it('turns unknown errors into FCT_E049 without leaking the message', () => {
    const hidden = toProblemDetails(new Error('db password is hunter2'), { requestId: 'r' })
    assert.equal(hidden.status, 500)
    assert.equal(hidden.code, 'FCT_E049')
    assert.equal(hidden.detail, undefined)
    assert.equal(hidden.requestId, 'r')
    assert.equal(toProblemDetails(new Error('boom'), { debug: true }).detail, 'boom')
    assert.equal(toProblemDetails('text', { debug: true }).detail, 'text')
    assert.equal(toProblemDetails(new FactoriaError('FCT_E041', 'nope')).code, 'FCT_E041')
  })

  it('isFactoriaError, explain and cause', () => {
    const cause = new Error('inner')
    const error = new FactoriaError('FCT_E001', 'cycle', { cause, meta: { path: ['A'] } })
    assert.equal(isFactoriaError(error), true)
    assert.equal(isFactoriaError(new Error('x')), false)
    assert.equal(error.cause, cause)
    assert.deepEqual(error.meta, { path: ['A'] })
    assert.equal(explain('FCT_E001'), ERROR_CODES.FCT_E001)
    assert.equal(explain('FCT_E999'), undefined)
    assert.equal(explain('toString'), undefined)
  })

  it('pluginError() prefixes the plugin name and keeps the cause', () => {
    const cause = new Error('disk full')
    const error = pluginError('@acme/audit', 'boot', cause)
    assert.equal(error.code, 'FCT_E025')
    assert.equal(error.message, '[@acme/audit] boot failed: disk full')
    assert.equal(error.cause, cause)
    assert.equal(pluginError('p', 'start', 'text').message, '[p] start failed: text')
  })

  it('errorFields() extracts log-safe fields without stack by default', () => {
    const plain = new TypeError('bad value')
    assert.deepEqual(errorFields(plain), { name: 'TypeError', message: 'bad value' })

    const withStack = errorFields(plain, { stack: true })
    assert.equal(withStack.name, 'TypeError')
    assert.equal(withStack.message, 'bad value')
    assert.match(withStack.stack ?? '', /bad value/)

    const coded = Object.assign(new Error('missing'), { code: 'ENOENT' })
    assert.deepEqual(errorFields(coded), { name: 'Error', message: 'missing', code: 'ENOENT' })

    const fct = new FactoriaError('FCT_E040', 'not found')
    assert.deepEqual(errorFields(fct), { name: 'FactoriaError', message: 'not found', code: 'FCT_E040' })

    assert.deepEqual(errorFields('raw string'), { name: 'Error', message: 'raw string' })
    assert.deepEqual(errorFields(Object.create(null)), { name: 'Error', message: '[Unserializable error]' })
  })
})
