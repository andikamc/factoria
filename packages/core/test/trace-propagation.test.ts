import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { setTracePropagator, traceCarrier, withTraceCarrier } from '../src/index.ts'
import type { TracePropagator } from '../src/index.ts'

afterEach(() => setTracePropagator(undefined))

/** A propagator that records its calls and reads the parent from a fixed traceparent. */
function fakePropagator(active: Record<string, string> | undefined) {
  const runs: Record<string, string>[] = []
  const propagator: TracePropagator = {
    inject: () => active,
    run: (carrier, fn) => {
      runs.push({ ...carrier })
      return fn()
    },
  }
  return { propagator, runs }
}

describe('trace propagation', () => {
  it('without a propagator, traceCarrier is undefined', () => {
    assert.equal(traceCarrier(), undefined)
  })

  it('without a propagator, withTraceCarrier just runs fn', () => {
    assert.equal(withTraceCarrier({ traceparent: '00-a-b-01' }, () => 42), 42)
    assert.equal(withTraceCarrier(undefined, () => 'plain'), 'plain')
  })

  it('with a propagator, traceCarrier returns what inject returns', () => {
    setTracePropagator(fakePropagator({ traceparent: '00-abc-def-01' }).propagator)
    assert.deepEqual(traceCarrier(), { traceparent: '00-abc-def-01' })
    setTracePropagator(fakePropagator(undefined).propagator)
    assert.equal(traceCarrier(), undefined)
  })

  it('with a propagator, withTraceCarrier delegates to run with the carrier', () => {
    const fake = fakePropagator(undefined)
    setTracePropagator(fake.propagator)
    assert.equal(withTraceCarrier({ traceparent: '00-abc-def-01' }, () => 'done'), 'done')
    assert.deepEqual(fake.runs, [{ traceparent: '00-abc-def-01' }])
  })

  it('with a propagator, an empty or missing carrier runs fn without delegating', () => {
    const fake = fakePropagator(undefined)
    setTracePropagator(fake.propagator)
    assert.equal(withTraceCarrier({}, () => 1), 1)
    assert.equal(withTraceCarrier(undefined, () => 2), 2)
    assert.deepEqual(fake.runs, [])
  })

  it('setTracePropagator(undefined) removes the installed propagator', () => {
    setTracePropagator(fakePropagator({ traceparent: 'x' }).propagator)
    setTracePropagator(undefined)
    assert.equal(traceCarrier(), undefined)
  })
})
