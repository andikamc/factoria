import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, it } from 'node:test'
import {
  createLogger,
  createRequestContext,
  currentContext,
  markRequestBound,
  requireContext,
  runWithContext,
  warnIfCaptured,
} from '../src/index.ts'

describe('request context', () => {
  it('keeps two concurrent contexts apart across await, timers and queued work', async () => {
    const handle = async (id: string) => {
      const ctx = createRequestContext({ requestId: id })
      return runWithContext(ctx, async () => {
        const seen: (string | undefined)[] = [currentContext()?.requestId]
        await sleep(id === 'a' ? 20 : 5)
        seen.push(currentContext()?.requestId)
        await new Promise<void>((resolve) =>
          setTimeout(() => {
            seen.push(currentContext()?.requestId)
            resolve()
          }, 5),
        )
        await new Promise<void>((resolve) =>
          queueMicrotask(() => {
            seen.push(currentContext()?.requestId)
            resolve()
          }),
        )
        await new Promise<void>((resolve) =>
          setImmediate(() => {
            seen.push(currentContext()?.requestId)
            resolve()
          }),
        )
        return seen
      })
    }
    const [a, b] = await Promise.all([handle('a'), handle('b')])
    assert.deepEqual(a, ['a', 'a', 'a', 'a', 'a'])
    assert.deepEqual(b, ['b', 'b', 'b', 'b', 'b'])
  })

  it('has no context outside a request, and requireContext() throws FCT_E005', () => {
    assert.equal(currentContext(), undefined)
    assert.throws(() => requireContext(), { code: 'FCT_E005' })
  })

  it('creates a request id with crypto.randomUUID by default', () => {
    const ctx = createRequestContext()
    assert.match(ctx.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.ok(ctx.locals instanceof Map)
  })
})

describe('captured request warning', () => {
  const capture = () => {
    const lines: string[] = []
    return { lines, logger: createLogger({ destination: { write: (line) => void lines.push(line) } }) }
  }

  it('warns once in development when a singleton stores the request context', () => {
    const { lines, logger } = capture()
    const ctx = createRequestContext()
    class Singleton {
      ctx = ctx
    }
    const singleton = new Singleton()
    assert.equal(warnIfCaptured('Singleton', singleton, logger, { production: false }), true)
    assert.equal(warnIfCaptured('Singleton', singleton, logger, { production: false }), false)
    assert.equal(lines.length, 1)
    assert.equal(JSON.parse(lines[0] ?? '{}').level, 'warn')
  })

  it('warns for a request-bound object passed directly', () => {
    const { lines, logger } = capture()
    const bound = markRequestBound({ user: 'x' })
    assert.equal(warnIfCaptured('S', bound, logger, { production: false }), true)
    assert.equal(lines.length, 1)
  })

  it('stays silent in production and for ordinary values', () => {
    const { lines, logger } = capture()
    const ctx = createRequestContext()
    assert.equal(warnIfCaptured('S', { ctx }, logger, { production: true }), false)
    assert.equal(warnIfCaptured('S', { plain: 1 }, logger, { production: false }), false)
    assert.equal(lines.length, 0)
  })
})
