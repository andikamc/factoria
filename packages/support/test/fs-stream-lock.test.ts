import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import * as fs from '../src/fs.ts'

const posix = process.platform !== 'win32'
const sandbox = mkdtempSync(join(tmpdir(), 'support-stream-lock-'))
let counter = 0
const caseDir = (): string => {
  const dir = join(sandbox, `case-${counter++}`)
  mkdirSync(dir)
  return dir
}
const tempsIn = (dir: string): string[] => readdirSync(dir).filter((name) => name.endsWith('.tmp'))

async function* chunks(parts: string[], delayMs = 0): AsyncGenerator<Uint8Array> {
  for (const part of parts) {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
    yield new TextEncoder().encode(part)
  }
}

before(() => mkdirSync(sandbox, { recursive: true }))
after(() => rmSync(sandbox, { recursive: true, force: true }))

describe('writeStreamAtomic', () => {
  it('writes an async iterable and reports the byte count', async () => {
    const file = join(caseDir(), 'out.txt')
    const result = await fs.writeStreamAtomic(file, chunks(['ab', 'cd', 'ef']))
    assert.deepEqual(result, { bytes: 6 })
    assert.equal(readFileSync(file, 'utf8'), 'abcdef')
  })

  it('accepts a Node Readable and a web ReadableStream', async () => {
    const dir = caseDir()
    await fs.writeStreamAtomic(join(dir, 'node.txt'), Readable.from([Buffer.from('node')]))
    await fs.writeStreamAtomic(join(dir, 'web.txt'), new Response('web').body as ReadableStream<Uint8Array>)
    assert.equal(readFileSync(join(dir, 'node.txt'), 'utf8'), 'node')
    assert.equal(readFileSync(join(dir, 'web.txt'), 'utf8'), 'web')
  })

  it('replaces an existing file and leaves no temp file', async () => {
    const dir = caseDir()
    const file = join(dir, 'out.txt')
    writeFileSync(file, 'old')
    await fs.writeStreamAtomic(file, chunks(['new']))
    assert.equal(readFileSync(file, 'utf8'), 'new')
    assert.deepEqual(tempsIn(dir), [])
  })

  it('an abort mid-stream leaves the target untouched and no temp file', async () => {
    const dir = caseDir()
    const file = join(dir, 'out.txt')
    writeFileSync(file, 'original')
    const controller = new AbortController()
    const pending = fs.writeStreamAtomic(file, chunks(['a', 'b', 'c', 'd', 'e'], 20), { signal: controller.signal })
    setTimeout(() => controller.abort(new Error('stop now')), 30)
    await assert.rejects(pending, { message: 'stop now' })
    assert.equal(readFileSync(file, 'utf8'), 'original')
    assert.deepEqual(tempsIn(dir), [])
  })

  it('an already-aborted signal rejects with the reason and writes nothing', async () => {
    const dir = caseDir()
    const file = join(dir, 'out.txt')
    const controller = new AbortController()
    controller.abort(new Error('early'))
    await assert.rejects(fs.writeStreamAtomic(file, chunks(['x']), { signal: controller.signal }), { message: 'early' })
    assert.equal(statSyncOrUndefined(file), undefined)
    assert.deepEqual(tempsIn(dir), [])
  })

  it('a throwing source leaves no temp file and keeps the target', async () => {
    const dir = caseDir()
    const file = join(dir, 'out.txt')
    writeFileSync(file, 'original')
    await assert.rejects(fs.writeStreamAtomic(file, failingSource()), { message: 'source failed' })
    assert.equal(readFileSync(file, 'utf8'), 'original')
    assert.deepEqual(tempsIn(dir), [])
  })

  it('ensureDir creates the parent first', async () => {
    const file = join(caseDir(), 'a', 'b', 'out.txt')
    await fs.writeStreamAtomic(file, chunks(['deep']), { ensureDir: true })
    assert.equal(readFileSync(file, 'utf8'), 'deep')
  })

  it('mode is applied to the new file', { skip: !posix }, async () => {
    const file = join(caseDir(), 'mode.txt')
    const previous = process.umask(0o077)
    try {
      await fs.writeStreamAtomic(file, chunks(['m']), { mode: 0o640 })
    } finally {
      process.umask(previous)
    }
    assert.equal(statSync(file).mode & 0o777, 0o640)
  })

  it('an existing target keeps its mode', { skip: !posix }, async () => {
    const file = join(caseDir(), 'keep.txt')
    writeFileSync(file, 'old')
    fs.chmodSync(file, 0o600)
    await fs.writeStreamAtomic(file, chunks(['new']))
    assert.equal(statSync(file).mode & 0o777, 0o600)
  })

  it('fsync is honoured and content is correct', async () => {
    const dir = caseDir()
    const file = join(dir, 'durable.txt')
    await fs.writeStreamAtomic(file, chunks(['durable']), { fsync: true })
    assert.equal(readFileSync(file, 'utf8'), 'durable')
    assert.deepEqual(tempsIn(dir), [])
  })
})

async function* failingSource(): AsyncGenerator<Uint8Array> {
  yield new TextEncoder().encode('partial')
  throw new Error('source failed')
}

function statSyncOrUndefined(path: string): unknown {
  try {
    return statSync(path)
  } catch {
    return undefined
  }
}

describe('withFileLock', () => {
  it('runs work, returns its result and removes the lock', async () => {
    const lock = join(caseDir(), 'job.lock')
    const result = await fs.withFileLock(lock, () => 42)
    assert.equal(result, 42)
    assert.equal(statSyncOrUndefined(lock), undefined)
  })

  it('the lock file records pid, hostname and acquiredAt while held', async () => {
    const lock = join(caseDir(), 'job.lock')
    await fs.withFileLock(lock, () => {
      const body = JSON.parse(readFileSync(lock, 'utf8')) as { pid: number; hostname: string; acquiredAt: string }
      assert.equal(body.pid, process.pid)
      assert.equal(typeof body.hostname, 'string')
      assert.ok(!Number.isNaN(Date.parse(body.acquiredAt)))
    })
  })

  it('a second holder fails at once with ELOCKED and the path', async () => {
    const lock = join(caseDir(), 'job.lock')
    await fs.withFileLock(lock, async () => {
      await assert.rejects(fs.withFileLock(lock, () => 'never'), { code: 'ELOCKED', path: lock })
    })
  })

  it('retries succeed once the first holder releases', async () => {
    const lock = join(caseDir(), 'job.lock')
    const first = fs.withFileLock(lock, () => new Promise((resolve) => setTimeout(resolve, 60)))
    const second = await fs.withFileLock(lock, () => 'second', { retries: 50, retryDelayMs: 10 })
    await first
    assert.equal(second, 'second')
  })

  it('a fresh lock is not stolen', async () => {
    const lock = join(caseDir(), 'job.lock')
    writeFileSync(lock, '{}')
    await assert.rejects(fs.withFileLock(lock, () => 'x', { staleMs: 60_000 }), { code: 'ELOCKED' })
    assert.equal(readFileSync(lock, 'utf8'), '{}')
  })

  it('a stale lock is taken over', async () => {
    const lock = join(caseDir(), 'job.lock')
    writeFileSync(lock, '{}')
    const old = new Date(Date.now() - 120_000)
    utimesSync(lock, old, old)
    const result = await fs.withFileLock(lock, () => 'stolen', { staleMs: 60_000 })
    assert.equal(result, 'stolen')
    assert.equal(statSyncOrUndefined(lock), undefined)
  })

  it('a long job keeps its lock fresh while it runs', async () => {
    const lock = join(caseDir(), 'long.lock')
    const result = await fs.withFileLock(lock, async () => {
      await new Promise((resolve) => setTimeout(resolve, 300))
      // A competitor with staleMs 100 would steal a lock older than 100 ms; the refresh keeps it under that.
      await assert.rejects(fs.withFileLock(lock, () => 'x', { staleMs: 100 }), { code: 'ELOCKED' })
      return 'long'
    }, { staleMs: 100 })
    assert.equal(result, 'long')
  })

  it('the lock is removed when work throws', async () => {
    const lock = join(caseDir(), 'job.lock')
    await assert.rejects(fs.withFileLock(lock, () => { throw new Error('boom') }), { message: 'boom' })
    assert.equal(statSyncOrUndefined(lock), undefined)
  })

  it('two concurrent stealers of a stale lock: exactly one wins', async () => {
    const lock = join(caseDir(), 'race.lock')
    writeFileSync(lock, '{}')
    const old = new Date(Date.now() - 120_000)
    utimesSync(lock, old, old)
    const attempts = await Promise.allSettled([
      fs.withFileLock(lock, () => new Promise((resolve) => setTimeout(resolve, 50)), { staleMs: 60_000 }),
      fs.withFileLock(lock, () => new Promise((resolve) => setTimeout(resolve, 50)), { staleMs: 60_000 }),
    ])
    const won = attempts.filter((result) => result.status === 'fulfilled')
    const lost = attempts.filter((result) => result.status === 'rejected')
    assert.equal(won.length, 1)
    assert.equal(lost.length, 1)
    assert.equal((lost[0] as PromiseRejectedResult).reason.code, 'ELOCKED')
  })

  it('many concurrent stealers of a stale lock never hold it at the same time', async () => {
    for (let round = 0; round < 20; round++) {
      const lock = join(caseDir(), `storm-${round}.lock`)
      writeFileSync(lock, '{}')
      const old = new Date(Date.now() - 120_000)
      utimesSync(lock, old, old)
      let holders = 0
      let most = 0
      const attempts = await Promise.allSettled(
        Array.from({ length: 8 }, () =>
          fs.withFileLock(lock, async () => {
            holders++
            most = Math.max(most, holders)
            await new Promise((resolve) => setTimeout(resolve, 5))
            holders--
          }, { staleMs: 60_000 }),
        ),
      )
      assert.equal(most, 1, `round ${round}: ${most} holders at once`)
      assert.ok(attempts.some((result) => result.status === 'fulfilled'), `round ${round}: nobody won`)
    }
  })

  it('a holder whose lock was taken over does not delete the new holder\u2019s lock', async () => {
    const lock = join(caseDir(), 'owner.lock')
    await fs.withFileLock(lock, () => {
      writeFileSync(lock, JSON.stringify({ token: 'someone-else' }))
    })
    assert.equal(readFileSync(lock, 'utf8'), JSON.stringify({ token: 'someone-else' }))
  })

  it('an abort stops the wait for the lock', async () => {
    const lock = join(caseDir(), 'job.lock')
    const controller = new AbortController()
    await fs.withFileLock(lock, async () => {
      const pending = fs.withFileLock(lock, () => 'x', { retries: 100, retryDelayMs: 20, signal: controller.signal })
      setTimeout(() => controller.abort(new Error('give up')), 30)
      await assert.rejects(pending, { message: 'give up' })
    })
  })
})
