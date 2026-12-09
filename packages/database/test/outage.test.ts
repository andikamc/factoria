import { strict as assert } from 'node:assert'
import { mkdtemp, readdir, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { createDatabaseManager, createOutageGuard, defineDatabaseConfig, isConnectionError, mysql, sqlite } from '../src/index.ts'

const dirs: string[] = []
async function markerDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-outage-test-'))
  dirs.push(dir)
  return dir
}
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
after(async () => manager.close())

/** A probe that counts calls and answers (or not) after `delayMs`. */
function fakeProbe(up: () => boolean, delayMs = 0) {
  const calls = { count: 0, concurrent: 0, maxConcurrent: 0 }
  const probe = async () => {
    calls.count++
    calls.concurrent++
    calls.maxConcurrent = Math.max(calls.maxConcurrent, calls.concurrent)
    try {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
      if (!up()) throw new Error('connect ECONNREFUSED')
    } finally {
      calls.concurrent--
    }
  }
  return { probe, calls }
}

describe('outage guard', () => {
  it('server answers a fresh connection → no outage, no alert (log a warning only)', async () => {
    const { probe, calls } = fakeProbe(() => true)
    const guard = createOutageGuard(manager, { markerDir: await markerDir(), probe })
    assert.deepEqual(await guard.check(new FactoriaError('FCT_E070', 'pool checkout failed')), { outage: false, probed: true })
    assert.equal(calls.count, 1)
  })

  it('down → one alert per cooldown, across two guards sharing the marker dir', async () => {
    const dir = await markerDir()
    let now = 0
    const cooldownMs = 2000
    const options = { markerDir: dir, cooldownMs, probeAttempts: 2, probeDelayMs: 1 }
    const a = createOutageGuard(manager, { ...options, probe: fakeProbe(() => false).probe })
    const b = createOutageGuard(manager, { ...options, probe: fakeProbe(() => false).probe })
    assert.equal(a.markerFile, b.markerFile)

    const first = await a.check()
    assert.deepEqual(first, { outage: true, alert: true, probed: true })
    // The other guard (another process in production) sees the same outage within the cooldown: no second alert.
    assert.deepEqual(await b.check(), { outage: true, alert: false, probed: true })
    assert.deepEqual(await a.check(), { outage: true, alert: false, probed: true })

    // After the cooldown, the next verdict alerts again, once.
    now = Date.now()
    await new Promise((resolve) => setTimeout(resolve, cooldownMs + 50))
    assert.ok(Date.now() - now >= cooldownMs)
    const again = await Promise.all([a.check(), b.check()])
    assert.equal(again.filter((verdict) => verdict.outage && verdict.alert).length, 1)
  })

  it('tries up to probeAttempts fresh connections, and a late answer is no outage', async () => {
    let attempt = 0
    const { probe, calls } = fakeProbe(() => ++attempt === 3)
    const guard = createOutageGuard(manager, { markerDir: await markerDir(), probe, probeAttempts: 3, probeDelayMs: 1 })
    assert.deepEqual(await guard.check(), { outage: false, probed: true })
    assert.equal(calls.count, 3)
  })

  it('concurrent checks from several guards → one probe at a time, shared verdict', async () => {
    const dir = await markerDir()
    const shared = fakeProbe(() => false, 60)
    const guards = Array.from({ length: 4 }, () => createOutageGuard(manager, { markerDir: dir, probe: shared.probe, probeAttempts: 1, cooldownMs: 60_000 }))
    const verdicts = await Promise.all(guards.flatMap((guard) => [guard.check(), guard.check()]))
    assert.equal(shared.calls.count, 1, 'exactly one probe ran')
    assert.equal(shared.calls.maxConcurrent, 1)
    assert.ok(verdicts.every((verdict) => verdict.outage))
    assert.equal(verdicts.filter((verdict) => verdict.outage && verdict.alert).length, 1, 'exactly one alert')
    assert.equal(verdicts.filter((verdict) => verdict.probed).length, 2, 'the prober guard and its in-process sharer')
    // The lock is released afterwards.
    assert.deepEqual((await readdir(dir)).filter((file) => file.endsWith('.lock')), [])
  })

  it('followers adopt "up" from the prober without probing', async () => {
    const dir = await markerDir()
    const shared = fakeProbe(() => true, 40)
    const guards = Array.from({ length: 3 }, () => createOutageGuard(manager, { markerDir: dir, probe: shared.probe }))
    const verdicts = await Promise.all(guards.map((guard) => guard.check()))
    assert.equal(shared.calls.count, 1)
    assert.ok(verdicts.every((verdict) => !verdict.outage))
  })

  it('a stale lock left by a dead prober is taken over', async () => {
    const dir = await markerDir()
    const { probe, calls } = fakeProbe(() => true)
    const guard = createOutageGuard(manager, { markerDir: dir, probe, probeAttempts: 1, probeTimeoutMs: 1, probeDelayMs: 1 })
    const { writeFile, utimes } = await import('@factoria-js/support/fs/promises')
    const lock = guard.markerFile.replace(/\.marker$/, '.probe.lock')
    await writeFile(lock, '99999 0')
    const old = new Date(Date.now() - 60_000)
    await utimes(lock, old, old)
    assert.deepEqual(await guard.check(), { outage: false, probed: true })
    assert.equal(calls.count, 1)
  })

  it('status() classifies without claiming an alert', async () => {
    const dir = await markerDir()
    let up = true
    const guard = createOutageGuard(manager, { markerDir: dir, probe: fakeProbe(() => up).probe, probeAttempts: 1 })
    assert.equal(await guard.status(), 'degraded')
    up = false
    assert.equal(await guard.status(), 'down')
    // The alert is still available to the error reporter.
    assert.deepEqual(await guard.check(), { outage: true, alert: true, probed: true })
  })

  it('the default probe opens a fresh connection (no pool, no retry) and reports a dead server as down', async () => {
    const down = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: mysql({ host: '127.0.0.1', port: 1, password: 's3cret-pw' }) } }))
    try {
      const guard = createOutageGuard(down, { markerDir: await markerDir(), probeAttempts: 2, probeDelayMs: 1, probeTimeoutMs: 2000 })
      const started = Date.now()
      assert.deepEqual(await guard.check(), { outage: true, alert: true, probed: true })
      assert.ok(Date.now() - started < 5000)
      // The live SQLite connection answers its fresh probe.
      const live = createOutageGuard(manager, { markerDir: await markerDir() })
      assert.deepEqual(await live.check(), { outage: false, probed: true })
    } finally {
      await down.close()
    }
  })

  it('marker files never carry host or credentials, and unknown connections are refused', async () => {
    const guard = createOutageGuard(manager, { markerDir: await markerDir() })
    assert.match(guard.markerFile, /[0-9a-f]{16}\.marker$/)
    assert.throws(() => createOutageGuard(manager, { connection: 'nope' }), { code: 'FCT_E070' })
  })

  it('isConnectionError matches FCT_E070 and FCT_E122 only', () => {
    assert.equal(isConnectionError(new FactoriaError('FCT_E070', 'x')), true)
    assert.equal(isConnectionError(new FactoriaError('FCT_E122', 'x')), true)
    assert.equal(isConnectionError(new FactoriaError('FCT_E071', 'x')), false)
    assert.equal(isConnectionError(new Error('x')), false)
  })
})
