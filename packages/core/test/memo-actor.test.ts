import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createRequestContext, currentActor, memo, runWithContext, setActor } from '../src/index.ts'

describe('memo', () => {
  it('computes once per key within one request', async () => {
    let calls = 0
    const compute = (): number => ++calls
    await runWithContext(createRequestContext(), async () => {
      assert.equal(await memo('k', compute), 1)
      assert.equal(await memo('k', compute), 1)
      assert.equal(await memo('other', compute), 2)
    })
    assert.equal(calls, 2)
  })

  it('shares one promise between concurrent calls in a request', async () => {
    let calls = 0
    const slow = async (): Promise<number> => {
      calls++
      await new Promise((resolve) => setTimeout(resolve, 20))
      return 7
    }
    const results = await runWithContext(createRequestContext(), () => Promise.all(Array.from({ length: 20 }, () => memo('slow', slow))))
    assert.deepEqual(new Set(results), new Set([7]))
    assert.equal(calls, 1)
  })

  it('does not cache outside a request context', async () => {
    let calls = 0
    await memo('k', () => ++calls)
    await memo('k', () => ++calls)
    assert.equal(calls, 2)
  })

  it('does not share values between two requests', async () => {
    const a = await runWithContext(createRequestContext(), () => memo('user', () => 'ana'))
    const b = await runWithContext(createRequestContext(), () => memo('user', () => 'budi'))
    assert.equal(a, 'ana')
    assert.equal(b, 'budi')
  })

  it('forgets a rejection so a later call retries', async () => {
    let calls = 0
    await runWithContext(createRequestContext(), async () => {
      await assert.rejects(memo('flaky', () => Promise.reject(new Error(`fail ${++calls}`))), /fail 1/)
      assert.equal(await memo('flaky', () => ++calls), 2)
    })
  })
})

describe('actor', () => {
  it('sets and reads the actor of the current request, keeping only actor fields', async () => {
    await runWithContext(createRequestContext(), async () => {
      assert.equal(currentActor(), undefined)
      const input = { id: 42, type: 'user', name: 'Ana', password: 'secret' }
      setActor(input)
      assert.deepEqual(currentActor(), { id: 42, type: 'user', name: 'Ana' })
      assert.ok(Object.isFrozen(currentActor()))
      await new Promise((resolve) => setTimeout(resolve, 1))
      assert.equal(currentActor()?.id, 42, 'survives await and timers')
      setActor(undefined)
      assert.equal(currentActor(), undefined)
    })
  })

  it('starts a context with an actor, and is undefined outside one', async () => {
    const ctx = createRequestContext({ actor: { id: 'svc-1', type: 'client' } })
    assert.deepEqual(runWithContext(ctx, () => currentActor()), { id: 'svc-1', type: 'client' })
    assert.equal(currentActor(), undefined)
  })

  it('rejects setActor outside a context and an actor without a valid id', () => {
    assert.throws(() => setActor({ id: 1 }), { code: 'FCT_E005' })
    assert.throws(() => runWithContext(createRequestContext(), () => setActor({ id: {} as unknown as string })), TypeError)
  })
})
