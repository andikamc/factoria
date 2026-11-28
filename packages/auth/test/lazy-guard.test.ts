import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { HttpContext } from '@factoria-js/core'
import { lazyGuard } from '../src/index.ts'
import type { Guard, GuardDependencies, GuardResult } from '../src/index.ts'

const ctx = {} as HttpContext
const dependencies = { database: () => {
  throw new Error('not used')
} } as GuardDependencies
const result: GuardResult = { user: { id: 7 }, abilities: ['*'] }

function fakeGuard(kind: string, options: { readonly attach?: (deps: GuardDependencies) => void } = {}) {
  const calls = { authenticate: 0, attach: [] as GuardDependencies[] }
  const guard: Guard = {
    kind,
    authenticate: async () => {
      calls.authenticate += 1
      return result
    },
    ...(options.attach === undefined ? {} : { attach: (deps: GuardDependencies) => { calls.attach.push(deps); options.attach?.(deps) } }),
  }
  return { guard, calls }
}

describe('lazyGuard', () => {
  it('exposes kind without calling the factory', () => {
    let factoryCalls = 0
    const guard = lazyGuard('token', () => {
      factoryCalls += 1
      return fakeGuard('token').guard
    })
    assert.equal(guard.kind, 'token')
    assert.equal(factoryCalls, 0)
  })

  it('does not call the factory at creation or from attach', () => {
    let factoryCalls = 0
    const guard = lazyGuard('session', () => {
      factoryCalls += 1
      return fakeGuard('session').guard
    })
    guard.attach?.(dependencies)
    assert.equal(factoryCalls, 0)
  })

  it('runs the factory once for concurrent first calls and returns the real result', async () => {
    let factoryCalls = 0
    const real = fakeGuard('oidc')
    const guard = lazyGuard('oidc', async () => {
      factoryCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      return real.guard
    })
    const results = await Promise.all([guard.authenticate(ctx), guard.authenticate(ctx)])
    assert.deepEqual(results, [result, result])
    assert.equal(factoryCalls, 1)
    assert.equal(real.calls.authenticate, 2)
    await guard.authenticate(ctx)
    assert.equal(factoryCalls, 1)
  })

  it('propagates a rejected factory error, then retries and succeeds', async () => {
    const failure = new Error('database down')
    let attempts = 0
    const guard = lazyGuard('token', () => {
      attempts += 1
      if (attempts === 1) return Promise.reject(failure)
      return fakeGuard('token').guard
    })
    await assert.rejects(guard.authenticate(ctx), (error) => error === failure)
    assert.deepEqual(await guard.authenticate(ctx), result)
    assert.equal(attempts, 2)
  })

  it('propagates a throwing factory error, then retries', async () => {
    const failure = new Error('bad config')
    let attempts = 0
    const guard = lazyGuard('token', () => {
      attempts += 1
      if (attempts === 1) throw failure
      return fakeGuard('token').guard
    })
    await assert.rejects(guard.authenticate(ctx), (error) => error === failure)
    assert.deepEqual(await guard.authenticate(ctx), result)
    assert.equal(attempts, 2)
  })

  it('hands stored attach dependencies to the real guard before its first authenticate', async () => {
    const real = fakeGuard('token', { attach: () => undefined })
    const guard = lazyGuard('token', () => real.guard)
    guard.attach?.(dependencies)
    assert.equal(real.calls.attach.length, 0)
    await guard.authenticate(ctx)
    assert.equal(real.calls.attach.length, 1)
    assert.equal(real.calls.attach[0], dependencies)
    await guard.authenticate(ctx)
    assert.equal(real.calls.attach.length, 1)
  })

  it('forwards attach directly once the real guard exists', async () => {
    const real = fakeGuard('token', { attach: () => undefined })
    const guard = lazyGuard('token', () => real.guard)
    await guard.authenticate(ctx)
    guard.attach?.(dependencies)
    assert.equal(real.calls.attach.length, 1)
    assert.equal(real.calls.attach[0], dependencies)
  })

  it('works with a real guard that has no attach', async () => {
    const real = fakeGuard('token')
    const guard = lazyGuard('token', () => real.guard)
    guard.attach?.(dependencies)
    assert.deepEqual(await guard.authenticate(ctx), result)
  })

  it('fails on a kind mismatch naming both kinds, and retries on the next call', async () => {
    let attempts = 0
    const guard = lazyGuard('token', () => {
      attempts += 1
      return fakeGuard(attempts === 1 ? 'session' : 'token').guard
    })
    await assert.rejects(guard.authenticate(ctx), (error: Error & { code?: string }) => {
      assert.equal(error.code, 'FCT_E024')
      assert.match(error.message, /"token"/)
      assert.match(error.message, /"session"/)
      return true
    })
    assert.deepEqual(await guard.authenticate(ctx), result)
    assert.equal(attempts, 2)
  })
})
