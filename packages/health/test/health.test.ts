import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createApp, definePlugin } from '@factoria-js/core'
import type { Plugin } from '@factoria-js/core'
import { createHttpServer, http } from '@factoria-js/http'
import type { Router } from '@factoria-js/http'
import { checkReadiness, health } from '../src/index.ts'
import type { HealthOptions } from '../src/index.ts'

/** Polls `condition` every 5 ms; fails after `timeout` ms instead of hanging. */
async function waitFor(condition: () => boolean, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeout} ms`)
    await sleep(5)
  }
}

async function startServer(options: HealthOptions | undefined, register?: (router: Router) => void, extra: readonly Plugin[] = []) {
  const app = createApp({
    name: 'health-test',
    environment: 'test',
    debug: false,
    processEnv: {},
    plugins: [http(), health(options), ...extra],
  })
  await app.run()
  if (register !== undefined) register(app.container.make('http.router'))
  const server = await createHttpServer(app, { host: '127.0.0.1', port: 0 })
  const address = await server.listen()
  return { app, server, base: `http://127.0.0.1:${address.port}` }
}

describe('health endpoints', () => {
  it('GET /health/live answers 200 and only live and ready exist by default', async () => {
    const { app, server, base } = await startServer(undefined)
    try {
      const live = await fetch(`${base}/health/live`)
      assert.equal(live.status, 200)
      assert.deepEqual(await live.json(), { status: 'ok' })
      const ready = await fetch(`${base}/health/ready`)
      assert.equal(ready.status, 200)
      assert.equal(((await ready.json()) as { status: string }).status, 'ok')
      assert.equal((await fetch(`${base}/health`)).status, 404)
      assert.equal((await fetch(`${base}/health/metrics`)).status, 404)
    } finally {
      await app.shutdown()
      await server.close()
    }
  })

  it('/health/ready is 503 with details when a check fails, throws or times out', async () => {
    const { app, server, base } = await startServer({
      timeout: 100,
      checks: {
        good: () => ({ ok: true }),
        bad: () => ({ ok: false, message: 'cache unreachable' }),
        boom: () => {
          throw new Error('exploded')
        },
        slow: () => new Promise(() => undefined),
      },
    })
    try {
      const ready = await fetch(`${base}/health/ready`)
      assert.equal(ready.status, 503)
      const body = (await ready.json()) as { status: string; checks: Record<string, { ok: boolean; message?: string }> }
      assert.equal(body.status, 'unavailable')
      assert.equal(body.checks.good?.ok, true)
      assert.deepEqual(body.checks.bad, { ok: false, message: 'cache unreachable' })
      assert.deepEqual(body.checks.boom, { ok: false, message: 'exploded' })
      assert.equal(body.checks.slow?.ok, false)
      assert.match(body.checks.slow?.message ?? '', /timed out/)
      // Liveness does not depend on readiness checks.
      assert.equal((await fetch(`${base}/health/live`)).status, 200)
    } finally {
      await app.shutdown()
      await server.close()
    }
  })

  it('honours a custom path and checks added by plugins through extend.healthCheck', async () => {
    let healthy = false
    const probe = definePlugin({
      name: 'probe',
      boot({ extend }) {
        extend.healthCheck({
          name: 'probe',
          run: () => Promise.resolve(healthy ? { status: 'ok' } : { status: 'down', detail: 'probe is down' }),
        })
      },
    })
    const { app, server, base } = await startServer({ path: '/_status' }, undefined, [probe()])
    try {
      assert.equal((await fetch(`${base}/health/live`)).status, 404)
      assert.equal((await fetch(`${base}/_status/live`)).status, 200)
      const down = await fetch(`${base}/_status/ready`)
      assert.equal(down.status, 503)
      const body = (await down.json()) as { checks: Record<string, { ok: boolean; message?: string }> }
      assert.deepEqual(body.checks.probe, { ok: false, message: 'probe is down' })
      healthy = true
      assert.equal((await fetch(`${base}/_status/ready`)).status, 200)
    } finally {
      await app.shutdown()
      await server.close()
    }
  })

  it('the database check reports degraded (200) or down (503) through an outage guard', async () => {
    const { createOutageGuard, database, defineDatabaseConfig, mysql } = await import('@factoria-js/database')
    const { mkdtemp, rm } = await import('@factoria-js/support/fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'fct-health-outage-'))
    let freshAnswers = true
    const config = defineDatabaseConfig({ default: 'main', connections: { main: mysql({ host: '127.0.0.1', port: 1, connectRetry: false }) } })
    // Guards are created once the app built its manager; health reads the record at request time.
    const outage: Record<string, ReturnType<typeof createOutageGuard>> = {}
    // A long check timeout: this test is about the degraded/down verdict. With the default 5 s, a slow first
    // connection attempt on a busy machine times the check out and answers 503 before the guard has classified it.
    const app = createApp({ name: 'health-test', environment: 'test', debug: false, processEnv: {}, plugins: [http(), database(config), health({ outage, timeout: 60_000 })] })
    await app.run()
    const guard = createOutageGuard(app.container.make('db'), {
      markerDir: dir,
      probeAttempts: 1,
      probe: async () => {
        if (!freshAnswers) throw new Error('connect ECONNREFUSED')
      },
    })
    outage.main = guard
    const server = await createHttpServer(app, { host: '127.0.0.1', port: 0 })
    const { port } = await server.listen()
    try {
      // The pool query fails, but a fresh connection answers: degraded, still ready.
      const degraded = await fetch(`http://127.0.0.1:${port}/health/ready`)
      assert.equal(degraded.status, 200)
      const body = (await degraded.json()) as { checks: Record<string, { ok: boolean; status?: string; message?: string }> }
      assert.equal(body.checks.database?.ok, true)
      assert.equal(body.checks.database?.status, 'degraded')
      assert.match(body.checks.database?.message ?? '', /^main: /)
      // No fresh connection either: down, 503.
      freshAnswers = false
      const down = await fetch(`http://127.0.0.1:${port}/health/ready`)
      assert.equal(down.status, 503)
      const downBody = (await down.json()) as { checks: Record<string, { ok: boolean; status?: string }> }
      assert.deepEqual([downBody.checks.database?.ok, downBody.checks.database?.status], [false, 'down'])
      // Readiness never claims the alert: the error reporter still gets it.
      assert.deepEqual(await guard.check(), { outage: true, alert: true, probed: true })
    } finally {
      await app.shutdown()
      await server.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('/health/ready flips to 503 at app:terminating while the in-flight request still completes', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    // The observer plugin boots after health and before createHttpServer, so its app:terminating
    // listener runs after health's flip and before http's stopAccepting: the listener still accepts
    // and the slow request is still running when it asks for readiness.
    const observed: { status: number; body: { status: string }; inFlight: number }[] = []
    const target: { base?: string; inFlight?: () => number } = {}
    const observer = definePlugin({
      name: 'observer',
      boot({ hooks }) {
        hooks.on('app:terminating', async () => {
          const ready = await fetch(`${target.base}/health/ready`, { headers: { connection: 'close' } })
          observed.push({ status: ready.status, body: (await ready.json()) as { status: string }, inFlight: target.inFlight?.() ?? -1 })
        })
      },
    })
    const { app, server, base } = await startServer(
      undefined,
      (router) => {
        router.get('/slow', async () => {
          await gate
          return Response.json({ done: true })
        })
      },
      [observer()],
    )
    target.base = base
    target.inFlight = () => server.kernel.inFlight
    try {
      // Sanity: ready before shutdown.
      assert.equal((await fetch(`${base}/health/ready`)).status, 200)

      const slow = fetch(`${base}/slow`, { headers: { connection: 'close' } })
      await waitFor(() => server.kernel.inFlight === 1)

      const shutdown = app.shutdown('SIGTERM')
      await waitFor(() => observed.length === 1)
      assert.equal(observed[0]?.status, 503)
      assert.equal(observed[0]?.body.status, 'shutting_down')
      // The slow request was still running when readiness reported 503.
      assert.equal(observed[0]?.inFlight, 1)

      release()
      const response = await slow
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { done: true })
      await shutdown
    } finally {
      release()
      await app.shutdown()
      await server.close()
    }
  })
})

describe('checkReadiness', () => {
  it('runs registered plugin checks, health() checks and database checks in-process with the HTTP report shape', async () => {
    const { createContainer } = await import('@factoria-js/core')
    const { database, defineDatabaseConfig, sqlite } = await import('@factoria-js/database')
    const probe = definePlugin({
      name: 'probe',
      boot({ extend }) {
        extend.healthCheck({
          name: 'probe',
          run: () => Promise.resolve({ status: 'ok' }),
        })
      },
    })
    const app = createApp({
      name: 'health-inproc',
      environment: 'test',
      debug: false,
      processEnv: {},
      plugins: [
        http(),
        database(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })),
        health({ checks: { cache: () => ({ ok: true }) } }),
        probe(),
      ],
    })
    await app.run()
    try {
      const okReport = await checkReadiness(app.container)
      assert.deepEqual(okReport, {
        status: 'ok',
        checks: {
          database: { ok: true },
          cache: { ok: true },
          probe: { ok: true },
        },
      })

      const failReport = await checkReadiness(app.container, {
        timeout: 50,
        checks: {
          cache: () => ({ ok: false, message: 'cache down' }),
          slow: () => new Promise(() => undefined),
        },
      })
      assert.equal(failReport.status, 'unavailable')
      assert.deepEqual(failReport.checks.cache, { ok: false, message: 'cache down' })
      assert.equal(failReport.checks.slow?.ok, false)
      assert.match(failReport.checks.slow?.message ?? '', /timed out/)

      // Works standalone without health() plugin registered too.
      const standalone = createContainer()
      assert.deepEqual(await checkReadiness(standalone, { checks: { ping: () => ({ ok: true }) } }), {
        status: 'ok',
        checks: { ping: { ok: true } },
      })
    } finally {
      await app.shutdown()
    }
    // After shutdown (app:terminating fired), readiness reports shutting_down.
    assert.deepEqual(await checkReadiness(app.container), { status: 'shutting_down', checks: {} })
  })
})
