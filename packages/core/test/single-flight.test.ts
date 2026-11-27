import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isFactoriaError, singleFlight } from '../src/index.ts'

describe('singleFlight', () => {
  it('shares one in-flight call between concurrent callers of the same key', async () => {
    let calls = 0
    let release!: (value: string) => void
    const fn = () => {
      calls++
      return new Promise<string>((resolve) => {
        release = resolve
      })
    }
    const a = singleFlight('token', fn)
    const b = singleFlight('token', fn)
    await Promise.resolve()
    release('t1')
    assert.deepEqual(await Promise.all([a, b]), ['t1', 't1'])
    assert.equal(calls, 1)
  })

  it('starts a fresh call once the previous one settled, and never caches a rejection', async () => {
    let calls = 0
    await assert.rejects(singleFlight('k', () => {
      calls++
      throw new Error('boom')
    }), /boom/)
    assert.equal(await singleFlight('k', () => ++calls), 2)
    assert.equal(await singleFlight('k', () => ++calls), 3)
  })

  it('keeps different keys independent', async () => {
    const [a, b] = await Promise.all([singleFlight('a', () => 'A'), singleFlight('b', () => 'B')])
    assert.deepEqual([a, b], ['A', 'B'])
  })

  it('lets one caller abort with FCT_E503 while the others still get the result', async () => {
    let release!: (value: number) => void
    const fn = () => new Promise<number>((resolve) => {
      release = resolve
    })
    const controller = new AbortController()
    const leaving = singleFlight('shared', fn, { signal: controller.signal })
    const staying = singleFlight('shared', fn)
    controller.abort()
    await assert.rejects(leaving, (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E503')
    release(42)
    assert.equal(await staying, 42)
  })

  it('rejects at once when the signal is already aborted, without calling fn', async () => {
    let called = false
    await assert.rejects(
      singleFlight('pre', () => { called = true }, { signal: AbortSignal.abort() }),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E503',
    )
    assert.equal(called, false)
  })
})
