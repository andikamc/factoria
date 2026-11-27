import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { captureLogs } from '../src/index.ts'

describe('captureLogs().waitFor', () => {
  it('resolves with a record logged after the call', async () => {
    const logs = captureLogs()
    const waiting = logs.waitFor('info', 'later')
    setTimeout(() => logs.logger.info('logged later'), 10)
    const record = await waiting
    assert.equal(record.msg, 'logged later')
  })

  it('resolves immediately when the record is already logged', async () => {
    const logs = captureLogs()
    logs.logger.warn({ code: 'X' }, 'already here')
    const record = await logs.waitFor('warn')
    assert.equal(record.code, 'X')
  })

  it('respects the text filter', async () => {
    const logs = captureLogs()
    const waiting = logs.waitFor('error', 'wanted', { timeoutMs: 1000 })
    logs.logger.error('other message')
    logs.logger.info('wanted but wrong level')
    logs.logger.error('the wanted one')
    const record = await waiting
    assert.equal(record.msg, 'the wanted one')
  })

  it('rejects with an Error naming the level and text after the timeout', async () => {
    const logs = captureLogs()
    await assert.rejects(logs.waitFor('fatal', 'never', { timeoutMs: 20 }), (error: unknown) =>
      error instanceof Error && error.message.includes('fatal') && error.message.includes('never'),
    )
  })

  it('refuses a timeout that is not a positive finite number', () => {
    const logs = captureLogs()
    assert.throws(() => logs.waitFor('info', undefined, { timeoutMs: 0 }), RangeError)
    assert.throws(() => logs.waitFor('info', undefined, { timeoutMs: -5 }), RangeError)
    assert.throws(() => logs.waitFor('info', undefined, { timeoutMs: Number.POSITIVE_INFINITY }), RangeError)
    assert.throws(() => logs.waitFor('info', undefined, { timeoutMs: Number.NaN }), RangeError)
  })
})
