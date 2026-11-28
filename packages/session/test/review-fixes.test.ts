import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import type { TestApp } from '@factoria-js/testing'
import { session } from '../src/index.ts'
import type { DeviceLimitOptions, Session } from '../src/index.ts'

const DESKTOP = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'

async function appWith(deviceLimit: DeviceLimitOptions): Promise<TestApp> {
  return createTestApp({
    plugins: [http(), session({ store: 'memory', deviceLimit })],
    routes: (router) => {
      router.post('/login', { use: ['session'] }, async ({ session: s }) => {
        await s.regenerate()
        await s.claimDevice?.(1)
        s.put('user', 1)
        return { ok: true }
      })
    },
  })
}

const signIns = async (app: TestApp, agents: readonly string[]): Promise<number[]> => {
  const statuses: number[] = []
  for (const agent of agents) statuses.push((await app.http.post('/login', { headers: { 'user-agent': agent } })).status)
  return statuses
}

describe('review fixes: device limits cannot be escaped by changing the User-Agent', () => {
  it('a default limit applies to kinds without their own entry', async () => {
    await using app = await appWith({ limits: { web: 1 }, default: 1, classify: (request) => request.headers.get('user-agent') ?? 'unknown' })
    // Every distinct User-Agent is its own kind here; without `default` each would be unlimited.
    assert.deepEqual(await signIns(app, ['a', 'b', 'b', 'c', 'c']), [200, 200, 409, 200, 409])
  })

  it('a total limit caps sessions across every kind', async () => {
    await using app = await appWith({ limits: { web: 2, mobile: 2 }, total: 2 })
    assert.deepEqual(await signIns(app, [DESKTOP, `${DESKTOP} Mobi`, `${DESKTOP} Mobi`]), [200, 200, 409])
  })

  it('evict oldest under the total limit signs out the oldest session of any kind', async () => {
    await using app = await appWith({ limits: { web: 5, mobile: 5 }, total: 1, evict: 'oldest' })
    assert.deepEqual(await signIns(app, [DESKTOP, `${DESKTOP} Mobi`]), [200, 200])
  })
})

describe('review fixes: new session members are optional on the public interface', () => {
  it('a 1.1-shaped Session still type-checks', () => {
    // Compiles only while claimDevice is optional on Session.
    const legacy: Session = {
      id: 'x',
      isNew: true,
      get: (() => undefined) as Session['get'],
      put() {},
      forget() {},
      flash() {},
      all: () => ({}),
      regenerate: async () => undefined,
      invalidate: async () => undefined,
    }
    assert.equal(legacy.isNew, true)
  })
})
