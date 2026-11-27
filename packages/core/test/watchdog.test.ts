import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'
import { FactoriaError, StallWatchdog, isFactoriaError } from '../src/index.ts'

afterEach(() => mock.timers.reset())

describe('StallWatchdog', () => {
  it('aborts with FCT_E138 and the stage after stallMs without progress', () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const dog = new StallWatchdog(4_000)
    dog.touch('query')
    mock.timers.tick(3_000)
    assert.equal(dog.signal.aborted, false)
    mock.timers.tick(2_000)
    assert.equal(dog.signal.aborted, true)
    assert.ok(isFactoriaError(dog.signal.reason))
    const reason = dog.signal.reason as FactoriaError
    assert.equal(reason.code, 'FCT_E138')
    assert.equal(reason.status, 503)
    assert.equal(reason.expose, true)
    assert.equal(reason.message, 'Work stalled: no progress for 5 s during "query".')
    assert.deepEqual(reason.meta, { stage: 'query', idleMs: 5_000 })
    dog[Symbol.dispose]()
  })

  it('names the default stage when touch() was never given one', () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const dog = new StallWatchdog(4_000)
    mock.timers.tick(4_000)
    assert.equal((dog.signal.reason as FactoriaError).meta.stage, 'start')
    dog[Symbol.dispose]()
  })

  it('touch() postpones the abort', () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const dog = new StallWatchdog(4_000)
    mock.timers.tick(3_000)
    dog.touch()
    mock.timers.tick(3_000)
    assert.equal(dog.signal.aborted, false)
    mock.timers.tick(1_000)
    assert.equal(dog.signal.aborted, true)
    dog[Symbol.dispose]()
  })

  it('keeps the stage given by the last touch() that named one', () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const dog = new StallWatchdog(4_000)
    dog.touch('write')
    dog.touch()
    mock.timers.tick(4_000)
    assert.equal((dog.signal.reason as FactoriaError).meta.stage, 'write')
    dog[Symbol.dispose]()
  })

  it('does not abort again once already aborted', () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const dog = new StallWatchdog(4_000)
    mock.timers.tick(4_000)
    const first = dog.signal.reason
    mock.timers.tick(10_000)
    assert.equal(dog.signal.reason, first)
    dog[Symbol.dispose]()
  })

  it('propagates an abort of the parent signal', () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const parent = new AbortController()
    const dog = new StallWatchdog(4_000, parent.signal)
    parent.abort(new Error('client gone'))
    assert.equal(dog.signal.aborted, true)
    assert.equal((dog.signal.reason as Error).message, 'client gone')
    dog[Symbol.dispose]()
  })

  it('dispose clears the timer so nothing aborts afterwards', () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const dog = new StallWatchdog(4_000)
    dog[Symbol.dispose]()
    mock.timers.tick(60_000)
    assert.equal(dog.signal.aborted, false)
  })

  it('uses a check interval of a quarter of stallMs, at least one second', () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const dog = new StallWatchdog(40_000)
    mock.timers.tick(9_999)
    assert.equal(dog.signal.aborted, false)
    mock.timers.tick(30_001)
    assert.equal(dog.signal.aborted, true)
    dog[Symbol.dispose]()
  })

  it('throws a RangeError for a stallMs that is not a positive finite number', () => {
    for (const stallMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => new StallWatchdog(stallMs), RangeError)
    }
  })
})
