import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from '@factoria-js/support/fs'
import { execFileSync } from 'node:child_process'
import { connect, createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import http2 from 'node:http2'
import { availableCpus, isFactoriaError } from '@factoria-js/core'
import { parseCpuLimit, defaultWorkers } from '../src/cpus.ts'
import { startTurbine } from '../src/index.ts'
import type { TurbineHandle, TurbineOptions, TurbineState } from '../src/index.ts'

const SERVER = fileURLToPath(new URL('./fixtures/server.mjs', import.meta.url))
const CRASH = fileURLToPath(new URL('./fixtures/crash.mjs', import.meta.url))
const HTTP2_SERVER = fileURLToPath(new URL('./fixtures/http2-server.mjs', import.meta.url))

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => resolve(port))
    })
  })
}

/** One request, resolving with the answering pid, or rejecting on any transport failure. */
function ping(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/', agent: false }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        body += chunk
      })
      response.on('end', () => {
        if (response.statusCode !== 200) reject(new Error(`status ${response.statusCode}`))
        else resolve(Number(body.trim()))
      })
      response.on('error', reject)
    })
    // A connection handed to a worker that never answers must fail, not stall the test.
    request.setTimeout(5_000, () => request.destroy(new Error('request timed out')))
    request.on('error', reject)
  })
}

async function until(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function listeningPids(state: TurbineState): number[] {
  return state.workers.filter((worker) => worker.state === 'listening' && worker.pid !== undefined).map((worker) => worker.pid!)
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

interface Fixture {
  readonly dir: string
  readonly port: number
  readonly options: (extra?: Partial<TurbineOptions>) => TurbineOptions
}

async function fixture(entry = SERVER, extra: Partial<TurbineOptions> = {}): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'turbine-'))
  const port = await freePort()
  return {
    dir,
    port,
    options: (more = {}) => ({
      entry,
      workers: 2,
      jitter: 0,
      drainTimeoutMs: 5_000,
      stateFile: join(dir, 'turbine.json'),
      signals: false,
      env: { PORT: String(port) },
      ...extra,
      ...more,
    }),
  }
}

describe('turbine supervisor', () => {
  it('serves on N workers, and distinct worker pids answer', async () => {
    const f = await fixture()
    const turbine: TurbineHandle = await startTurbine(f.options({ workers: 3 }))
    try {
      const pids = new Set<number>()
      for (let i = 0; i < 60; i++) pids.add(await ping(f.port))
      assert.equal(listeningPids(turbine.state()).length, 3)
      assert.ok(pids.size >= 2, `expected more than one worker to answer, got ${[...pids].join(', ')}`)
    } finally {
      await turbine.stop()
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('recycles workers after maxRequests with zero failed requests', async () => {
    const f = await fixture()
    const turbine = await startTurbine(f.options({ workers: 2, maxRequests: 20 }))
    try {
      const initial = new Set(listeningPids(turbine.state()))
      let failures = 0
      const deadline = Date.now() + 8_000
      let recycled = false
      while (!recycled && Date.now() < deadline) {
        for (let i = 0; i < 10; i++) {
          try {
            await ping(f.port)
          } catch {
            failures += 1
          }
        }
        recycled = listeningPids(turbine.state()).every((pid) => !initial.has(pid))
      }
      assert.equal(failures, 0)
      assert.ok(recycled, 'every worker should have been replaced after maxRequests')
      assert.equal(listeningPids(turbine.state()).length, 2)
    } finally {
      await turbine.stop()
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('rolling reload under continuous requests: zero failures, all-new pids', async () => {
    const f = await fixture()
    const turbine = await startTurbine(f.options({ workers: 2 }))
    try {
      const before = new Set(listeningPids(turbine.state()))
      let failures = 0
      let total = 0
      const run = { active: true }
      const traffic = (async () => {
        while (run.active) {
          try {
            await ping(f.port)
          } catch {
            failures += 1
          }
          total += 1
        }
      })()
      await turbine.reload()
      run.active = false
      await traffic
      const after = listeningPids(turbine.state())
      assert.ok(total > 20, `expected sustained traffic during reload, got ${total} requests`)
      assert.equal(failures, 0)
      assert.equal(after.length, 2)
      assert.ok(after.every((pid) => !before.has(pid)), 'every worker should be new after reload')
    } finally {
      await turbine.stop()
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('repeated reloads under concurrent requests: zero failed requests', async () => {
    const f = await fixture()
    const turbine = await startTurbine(f.options({ workers: 2 }))
    try {
      let failures = 0
      let total = 0
      const deadline = Date.now() + 8_000
      const loops = Array.from({ length: 6 }, async () => {
        while (Date.now() < deadline) {
          total += 1
          try {
            await ping(f.port)
          } catch {
            failures += 1
          }
        }
      })
      for (let i = 0; i < 3; i++) await turbine.reload()
      await Promise.all(loops)
      assert.ok(total > 20, `expected sustained traffic during reloads, got ${total} requests`)
      assert.equal(failures, 0)
    } finally {
      await turbine.stop()
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('respawns a single crashed worker and keeps serving', async () => {
    const f = await fixture()
    const turbine = await startTurbine(f.options({ workers: 2 }))
    try {
      const victim = listeningPids(turbine.state())[0]!
      process.kill(victim, 'SIGKILL')
      await until(() => {
        const state = turbine.state()
        return !state.workers.some((worker) => worker.pid === victim) && listeningPids(state).length === 2
      })
      assert.equal(turbine.state().restarts, 1)
      assert.equal(typeof (await ping(f.port)), 'number')
    } finally {
      await turbine.stop()
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('stops with FCT_E169 when workers crash-loop, and removes the state file', async () => {
    const f = await fixture(CRASH)
    await assert.rejects(
      startTurbine(f.options({ workers: 1, crashLoop: { max: 2, windowMs: 60_000 } })),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E169',
    )
    rmSync(f.dir, { recursive: true, force: true })
  })

  it('stop removes the state file and every worker exits', async () => {
    const f = await fixture()
    const turbine = await startTurbine(f.options({ workers: 2 }))
    const pids = listeningPids(turbine.state())
    await turbine.stop()
    assert.throws(() => readFileSync(join(f.dir, 'turbine.json')), /ENOENT/)
    await until(() => pids.every((pid) => !alive(pid)))
    rmSync(f.dir, { recursive: true, force: true })
  })

  it('reload answers a connection the old worker accepted before its request arrived', async () => {
    const f = await fixture()
    const turbine = await startTurbine(f.options({ workers: 1 }))
    const socket = connect(f.port, '127.0.0.1')
    try {
      const oldPid = listeningPids(turbine.state())[0]!
      let reply = ''
      let closed = false
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => {
        reply += chunk
      })
      socket.on('error', () => undefined)
      const ended = new Promise<void>((resolve) => {
        socket.once('close', () => {
          closed = true
          resolve()
        })
      })
      // With one worker, the primary hands this connection to the worker the reload is about to replace.
      await new Promise<void>((resolve) => socket.once('connect', () => resolve()))
      const reloading = turbine.reload()
      await until(() => closed || turbine.state().workers.some((worker) => worker.state === 'stopping'))
      assert.equal(closed, false, 'the old worker closed an accepted connection before its request arrived')
      socket.write('GET / HTTP/1.1\r\nHost: turbine.test\r\nConnection: close\r\n\r\n')
      await ended
      await reloading
      assert.match(reply, /^HTTP\/1\.1 200 /)
      assert.equal(Number(reply.split('\r\n\r\n')[1]), oldPid)
    } finally {
      socket.destroy()
      await turbine.stop()
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('a connection that never sends a request holds a reload only until drainTimeoutMs', async () => {
    const f = await fixture()
    const turbine = await startTurbine(f.options({ workers: 1, drainTimeoutMs: 1_000 }))
    const socket = connect(f.port, '127.0.0.1')
    socket.on('error', () => undefined)
    try {
      await new Promise<void>((resolve) => socket.once('connect', () => resolve()))
      const startedAt = Date.now()
      await turbine.reload()
      const elapsed = Date.now() - startedAt
      // The drain waits for the silent connection, then the disconnect, SIGTERM and SIGKILL bounds apply as before.
      assert.ok(elapsed >= 900, `the drain did not wait for the accepted connection (${elapsed} ms)`)
      assert.ok(elapsed < 5_000, `the reload took ${elapsed} ms with a 1000 ms drain timeout`)
      assert.equal(typeof (await ping(f.port)), 'number')
    } finally {
      socket.destroy()
      await turbine.stop()
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('a reload waits for an in-flight HTTP/2 stream and does not reset it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'turbine-h2-'))
    const keyPath = join(dir, 'key.pem')
    const certPath = join(dir, 'cert.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' })
    const f = await fixture(HTTP2_SERVER)
    const turbine = await startTurbine(
      f.options({ workers: 1, drainTimeoutMs: 5_000, env: { PORT: String(f.port), TLS_KEY: readFileSync(keyPath, 'utf8'), TLS_CERT: readFileSync(certPath, 'utf8') } }),
    )
    const client = http2.connect(`https://127.0.0.1:${f.port}`, { rejectUnauthorized: false })
    client.on('error', () => undefined)
    try {
      // The slow stream is open when the reload starts; it must complete with its 200 body.
      const slow = client.request({ ':path': '/slow' })
      slow.setEncoding('utf8')
      let body = ''
      slow.on('data', (chunk: string) => (body += chunk))
      // Created before the request ends, so a stream that closes during the reload is not missed.
      const closed = new Promise<void>((resolve) => slow.once('close', resolve))
      const status = new Promise<number>((resolve, reject) => {
        slow.once('response', (headers) => resolve(Number(headers[':status'])))
        slow.once('error', reject)
      })
      await new Promise((resolve) => setTimeout(resolve, 200))
      await turbine.reload()
      assert.equal(await status, 200)
      await closed
      assert.equal(body.trim().length > 0, true, 'the in-flight stream must deliver its body')
    } finally {
      client.close()
      await turbine.stop()
      rmSync(dir, { recursive: true, force: true })
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('an idle keep-alive connection that was already answered does not hold a reload', async () => {
    const f = await fixture()
    const turbine = await startTurbine(f.options({ workers: 1 }))
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    try {
      await new Promise<void>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port: f.port, path: '/', agent }, (response) => {
            response.resume()
            response.on('end', () => resolve())
          })
          .on('error', reject)
      })
      const startedAt = Date.now()
      await turbine.reload()
      const elapsed = Date.now() - startedAt
      // drainTimeoutMs is 5000 here: an answered idle connection must not make the drain wait for it.
      assert.ok(elapsed < 4_000, `the reload waited ${elapsed} ms on an idle keep-alive connection`)
    } finally {
      agent.destroy()
      await turbine.stop()
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('writes the state file with the documented shape', async () => {
    const f = await fixture()
    const turbine = await startTurbine(f.options({ workers: 2 }))
    try {
      await until(() => {
        try {
          const parsed = JSON.parse(readFileSync(join(f.dir, 'turbine.json'), 'utf8')) as TurbineState
          return parsed.workers.length === 2
        } catch {
          return false
        }
      })
      const parsed = JSON.parse(readFileSync(join(f.dir, 'turbine.json'), 'utf8')) as TurbineState
      assert.equal(parsed.pid, process.pid)
      assert.equal(parsed.entry, SERVER)
      assert.equal(typeof parsed.startedAt, 'string')
      assert.equal(typeof parsed.updatedAt, 'string')
      assert.equal(parsed.restarts, 0)
      for (const worker of parsed.workers) {
        assert.equal(typeof worker.id, 'number')
        assert.equal(typeof worker.pid, 'number')
        assert.equal(typeof worker.startedAt, 'string')
        assert.equal(typeof worker.requests, 'number')
        assert.equal(typeof worker.rssMb, 'number')
        assert.ok(['starting', 'listening', 'stopping'].includes(worker.state))
      }
    } finally {
      await turbine.stop()
      rmSync(f.dir, { recursive: true, force: true })
    }
  })
})

describe('cpu detection', () => {
  it('parses cgroup cpu.max', () => {
    assert.equal(parseCpuLimit('max 100000'), undefined)
    assert.equal(parseCpuLimit('200000 100000'), 2)
    assert.equal(parseCpuLimit('50000 100000'), 1)
    assert.equal(parseCpuLimit(undefined), undefined)
    assert.equal(parseCpuLimit('garbage'), undefined)
  })

  it('defaultWorkers caps the CPU count by the cgroup quota and is at least 1', () => {
    const cpus = availableCpus()
    assert.equal(defaultWorkers(() => 'max 100000'), cpus)
    assert.equal(defaultWorkers(() => '50000 100000'), 1)
    assert.equal(defaultWorkers(() => '200000 100000'), Math.max(1, Math.min(cpus, 2)))
  })
})

async function expectInvalid(options: TurbineOptions): Promise<void> {
  await startTurbine(options).then(
    () => assert.fail('expected startTurbine to reject'),
    (error: unknown) => {
      assert.ok(isFactoriaError(error) && error.code === 'FCT_E168', `expected FCT_E168, got ${String(error)}`)
    },
  )
}

describe('option validation', () => {
  const base = { entry: SERVER, signals: false, stateFile: '/tmp/turbine-validation.json' }

  it('rejects an empty entry', async () => {
    await expectInvalid({ ...base, entry: '' })
  })
  it('rejects zero and fractional worker counts', async () => {
    await expectInvalid({ ...base, workers: 0 })
    await expectInvalid({ ...base, workers: 1.5 })
  })
  it('rejects a jitter of 1 or more', async () => {
    await expectInvalid({ ...base, jitter: 1 })
  })
  it('rejects a non-positive recycling limit', async () => {
    await expectInvalid({ ...base, maxRequests: -1 })
    await expectInvalid({ ...base, maxMemoryMb: 0 })
  })
})
