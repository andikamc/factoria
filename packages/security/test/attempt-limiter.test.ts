import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createMemoryStore } from '@factoria-js/cache'
import { attemptLimiter } from '../src/index.ts'

describe('attemptLimiter', () => {
  it('blocks a key after limit failures, reports the retry time, and clear() forgets it', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000 })
    const cache = createMemoryStore()
    const limiter = attemptLimiter({ cache, name: 'login', limit: 2, windowMs: 60_000 })

    assert.deepEqual(await limiter.check('ann@example.test'), { blocked: false, remaining: 2, retryAfterMs: 0 })
    assert.deepEqual(await limiter.check('ann@example.test'), { blocked: false, remaining: 2, retryAfterMs: 0 }, 'check() does not count')
    assert.deepEqual(await limiter.fail('ann@example.test'), { blocked: false, remaining: 1, retryAfterMs: 0 })
    assert.deepEqual(await limiter.fail('ann@example.test'), { blocked: true, remaining: 0, retryAfterMs: 59_000 })
    assert.equal((await limiter.check('ann@example.test')).blocked, true)

    await limiter.clear('ann@example.test')
    assert.deepEqual(await limiter.check('ann@example.test'), { blocked: false, remaining: 2, retryAfterMs: 0 })
  })

  it('starts a fresh count when the window rolls over', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 0 })
    const limiter = attemptLimiter({ cache: createMemoryStore(), name: 'login', limit: 1, windowMs: 1_000 })
    assert.equal((await limiter.fail('bo')).blocked, true)
    t.mock.timers.tick(1_000)
    assert.equal((await limiter.check('bo')).blocked, false)
  })

  it('never stores the key in clear: the cache holds only hashed keys', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 0 })
    const seen: string[] = []
    const cache = createMemoryStore()
    const recording = { ...cache, increment: (key: string, by?: number, ttlMs?: number) => (seen.push(key), cache.increment(key, by, ttlMs)) }
    const limiter = attemptLimiter({ cache: recording, name: 'login', limit: 5, windowMs: 60_000 })
    await limiter.fail('ann@example.test')
    assert.equal(seen.length, 1)
    assert.doesNotMatch(seen[0]!, /ann@example\.test/)
    assert.match(seen[0]!, /^attempts:login:[0-9a-f]{64}:0$/)
  })

  it('validates limit, windowMs, and windowMode', () => {
    const cache = createMemoryStore()
    assert.throws(() => attemptLimiter({ cache, name: 'x', limit: 0, windowMs: 1000 }), /positive integers/)
    assert.throws(() => attemptLimiter({ cache, name: 'x', limit: 1, windowMs: 1.5 }), /positive integers/)
    assert.throws(() => attemptLimiter({ cache, name: 'x', limit: 1, windowMs: 1000, windowMode: 'sliding' as never }), /windowMode/)
  })

  it('first-failure mode starts the window at the first failed attempt instead of clock boundaries', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 50_000 })
    const cache = createMemoryStore()
    const limiter = attemptLimiter({ cache, name: 'login', limit: 2, windowMs: 60_000, windowMode: 'first-failure' })

    // No failures yet: check does not start a window.
    assert.deepEqual(await limiter.check('ann@example.test'), { blocked: false, remaining: 2, retryAfterMs: 0 })

    // First failure at t=50_000 starts the 60_000ms window until t=110_000.
    assert.deepEqual(await limiter.fail('ann@example.test'), { blocked: false, remaining: 1, retryAfterMs: 0 })

    // Crosses clock boundary t=60_000: still inside the [50_000, 110_000) window!
    t.mock.timers.tick(20_000) // now = 70_000
    assert.deepEqual(await limiter.fail('ann@example.test'), { blocked: true, remaining: 0, retryAfterMs: 40_000 })

    t.mock.timers.tick(20_000) // now = 90_000
    assert.deepEqual(await limiter.check('ann@example.test'), { blocked: true, remaining: 0, retryAfterMs: 20_000 })

    // At t=110_000 the window expires.
    t.mock.timers.tick(20_000) // now = 110_000
    assert.deepEqual(await limiter.check('ann@example.test'), { blocked: false, remaining: 2, retryAfterMs: 0 })

    // clear() resets both the counter and the window start.
    assert.deepEqual(await limiter.fail('ann@example.test'), { blocked: false, remaining: 1, retryAfterMs: 0 })
    await limiter.clear('ann@example.test')
    assert.deepEqual(await limiter.check('ann@example.test'), { blocked: false, remaining: 2, retryAfterMs: 0 })
  })
})
