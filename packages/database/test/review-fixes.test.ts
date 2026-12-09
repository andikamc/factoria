import { strict as assert } from 'node:assert'
import { lstat, mkdtemp, readFile, rm, stat, symlink, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { createConnectionRegistry, createDatabaseManager, createOutageGuard, defineDatabaseConfig, sqlite } from '../src/index.ts'
import { resolveConnectRetry, withConnectRetry } from '../src/retry.ts'

const dirs: string[] = []
const tempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

/** Resolves with 'answered', or 'BLOCKED' when `promise` takes longer than `ms`. */
const within = (promise: Promise<unknown>, ms: number): Promise<string> =>
  Promise.race([promise.then(() => 'answered'), new Promise<string>((resolve) => setTimeout(() => resolve('BLOCKED'), ms).unref())])

async function seeded(file: string, rows = 50) {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file, streamIdleMs: 300 }) } }))
  await db.rawQuery('create table t (id integer primary key)')
  await db.rawQuery(`insert into t (id) with recursive n(i) as (select 1 union all select i + 1 from n where i < ${rows}) select i from n`)
  return db
}

describe('review fixes: sqlite streams never block other queries', () => {
  it('an abandoned iterator (one next(), then dropped) does not block a later query (file database)', async () => {
    const db = await seeded(join(await tempDir('fct-stream-'), 'a.db'))
    await db.stream('select id from t')[Symbol.asyncIterator]().next()
    assert.equal(await within(db.rawQuery('select 1'), 500), 'answered')
    await db.close()
  })

  it('a stalled consumer does not block queries or writes (file database: separate read connection)', async () => {
    const db = await seeded(join(await tempDir('fct-stream-'), 'b.db'))
    const { promise: stall, resolve: release } = Promise.withResolvers<void>()
    const consumer = (async () => {
      for await (const row of db.stream('select id from t')) {
        void row
        await stall
      }
    })()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(await within(db.rawQuery('select 1'), 500), 'answered')
    assert.equal(await within(db.rawQuery('insert into t (id) values (1000)'), 500), 'answered')
    release()
    await consumer
    await db.close()
  })

  it('a stalled :memory: stream releases the queue between batches', async () => {
    const db = await seeded(':memory:', 2000)
    const { promise: stall, resolve: release } = Promise.withResolvers<void>()
    const consumer = (async () => {
      for await (const row of db.stream('select id from t')) {
        void row
        await stall
      }
    })()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(await within(db.rawQuery('select 1'), 500), 'answered')
    release()
    await consumer
    await db.close()
  })

  it('an abandoned :memory: iterator does not block a later query', async () => {
    const db = await seeded(':memory:')
    await db.stream('select id from t')[Symbol.asyncIterator]().next()
    assert.equal(await within(db.rawQuery('select 1'), 500), 'answered')
    await db.close()
  })

  it('a stream not pulled for streamIdleMs is closed: its next pull fails, and nothing stays held', async () => {
    const db = await seeded(join(await tempDir('fct-stream-'), 'c.db'))
    const iterator = db.stream('select id from t')[Symbol.asyncIterator]()
    await iterator.next()
    await new Promise((resolve) => setTimeout(resolve, 450))
    await assert.rejects(iterator.next(), (error: FactoriaError) => error.code === 'FCT_E071' && /idle/.test(error.message))
    // Closing the database must not wait for the abandoned stream either.
    assert.equal(await within(db.close(), 500), 'answered')
  })
})

describe('review fixes: connect retry total deadline', () => {
  it('maxMs bounds the total time, attempt time included', async () => {
    const retry = resolveConnectRetry({ attempts: 10, maxMs: 1000 }, 'mysql') as { attempts: number; maxMs: number }
    const started = Date.now()
    await assert.rejects(
      withConnectRetry(retry, async () => {
        await new Promise((resolve) => setTimeout(resolve, 300))
        throw Object.assign(new Error('Too many connections'), { code: 'ER_CON_COUNT_ERROR' })
      }, (cause, attempts) => new FactoriaError('FCT_E122', `after ${attempts}`, { cause })),
      { code: 'FCT_E122' },
    )
    const elapsed = Date.now() - started
    assert.ok(elapsed <= 1000 + 350, `took ${elapsed} ms for maxMs 1000 (one attempt may finish past the deadline)`)
  })

  it('a timed-out attempt counts against the deadline: no second attempt once it is spent', async () => {
    const retry = resolveConnectRetry({ attempts: 5, maxMs: 200 }, 'mysql') as { attempts: number; maxMs: number }
    let calls = 0
    await assert.rejects(withConnectRetry(retry, async () => {
      calls++
      await new Promise((resolve) => setTimeout(resolve, 250))
      throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })
    }, (cause) => new FactoriaError('FCT_E122', 'x', { cause })), { code: 'FCT_E122' })
    assert.equal(calls, 1)
  })
})

/** A probe for a server that never answers. */
async function down(): Promise<void> {
  throw new Error('down')
}

/** A stub resolver answering one IPv6 address. */
const resolveTo = (address: string) => async () => [{ address, family: 6 }]

describe('review fixes: outage guard files', () => {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  after(() => db.close())

  it('a marker planted as a symlink is never followed: the target file is untouched', async () => {
    const root = await tempDir('fct-outage-')
    const victim = join(root, 'victim.txt')
    await writeFile(victim, 'IMPORTANT')
    const guard = createOutageGuard(db, { markerDir: join(root, 'shared'), probe: down, probeAttempts: 1 })
    await guard.check() // creates the directory
    await rm(guard.markerFile, { force: true })
    await symlink(victim, guard.markerFile)
    await guard.check()
    assert.equal(await readFile(victim, 'utf8'), 'IMPORTANT')
  })

  it('a planted lock that is kept fresh does not fake an outage: the follower probes itself after waitMs', async () => {
    const dir = join(await tempDir('fct-outage-'), 'shared')
    let probes = 0
    const guard = createOutageGuard(db, { markerDir: dir, probe: async () => void probes++, waitMs: 200 })
    await guard.check()
    const lock = guard.markerFile.replace(/\.marker$/, '.probe.lock')
    // The earlier verdict is older than the next call (verdicts are in whole ms).
    await new Promise((resolve) => setTimeout(resolve, 5))
    await writeFile(lock, 'x')
    const keepFresh = setInterval(() => void writeFile(lock, 'x').catch(() => undefined), 30)
    try {
      const before = probes
      const verdict = await guard.check()
      assert.equal(verdict.outage, false, 'the server answers: no outage')
      assert.equal(probes, before + 1, 'the follower probed the server itself once the planted lock outlived waitMs')
    } finally {
      clearInterval(keepFresh)
    }
  })

  it('creates the directory 0700 and its files 0600', async () => {
    const dir = join(await tempDir('fct-outage-'), 'fresh')
    const guard = createOutageGuard(db, { markerDir: dir, probe: down, probeAttempts: 1 })
    await guard.check()
    assert.equal((await stat(dir)).mode & 0o777, 0o700)
    assert.equal((await stat(guard.markerFile)).mode & 0o777, 0o600)
  })

  it('a marker directory that is a symlink is refused: no marker is written, the probe still decides', async () => {
    const root = await tempDir('fct-outage-')
    const real = join(root, 'real')
    const link = join(root, 'link')
    await createOutageGuard(db, { markerDir: real, probe: down, probeAttempts: 1 }).check()
    await symlink(real, link)
    const warnings: string[] = []
    const guard = createOutageGuard(db, { markerDir: link, probe: down, probeAttempts: 1, logger: { warn: (message: string) => void warnings.push(message) } })
    const verdict = await guard.check()
    assert.equal(verdict.outage, true)
    assert.ok(warnings.some((message) => /symlink|owned/.test(message)), warnings.join('; '))
    assert.equal((await lstat(link)).isSymbolicLink(), true)
  })

  it('the default directory is per user', () => {
    const guard = createOutageGuard(db, { probe: down })
    assert.match(guard.markerFile, new RegExp(`factoria-outage-${process.getuid?.() ?? ''}`))
  })
})

describe('review fixes: registry refuses addresses embedded in NAT64, 6to4 and Teredo', () => {
  for (const [label, address] of [
    ['NAT64 64:ff9b::/96 of cloud metadata', '64:ff9b::a9fe:a9fe'],
    ['NAT64 64:ff9b::/96 of loopback', '64:ff9b::7f00:1'],
    ['local-use NAT64 64:ff9b:1::/48 of 10.0.0.1', '64:ff9b:1::a00:1'],
    ['6to4 2002::/16 of 127.0.0.1', '2002:7f00:1::1'],
    ['6to4 2002::/16 of 169.254.169.254', '2002:a9fe:a9fe::1'],
    ['Teredo 2001::/32 (client 192.168.0.1, obfuscated)', '2001:0:4136:e378:8000:63bf:3f57:fffe'],
  ] as const) {
    it(`refuses a listed name resolving to ${label}`, async () => {
      const registry = createConnectionRegistry({ allowedHosts: ['db.example.com'], connect: () => sqlite({ file: ':memory:' }), resolve: resolveTo(address) })
      await assert.rejects(registry.get({ host: 'db.example.com' }).rawQuery('select 1'), { code: 'FCT_E123' })
      await registry.closeAll()
    })
  }

  it('still allows NAT64 of a public address, and an embedded private network when it is listed', async () => {
    const pub = createConnectionRegistry({ allowedHosts: ['db.example.com'], connect: () => sqlite({ file: ':memory:' }), resolve: resolveTo('64:ff9b::5db8:d822') })
    await pub.get({ host: 'db.example.com' }).rawQuery('select 1')
    await pub.closeAll()
    const listed = createConnectionRegistry({ allowedHosts: ['db.example.com', '10.0.0.0/8'], connect: () => sqlite({ file: ':memory:' }), resolve: resolveTo('64:ff9b:1::a00:1') })
    await listed.get({ host: 'db.example.com' }).rawQuery('select 1')
    await listed.closeAll()
  })
})
