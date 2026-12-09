import { strict as assert } from 'node:assert'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import { createConnectionRegistry, createDatabaseManager, defineDatabaseConfig, mysql } from '../src/index.ts'
import type { ConnectRetry, Transaction } from '../src/index.ts'
import { dockerAvailable, startEngine } from '../src/conformance/engines.ts'
import type { RunningEngine } from '../src/conformance/engines.ts'

// Real MySQL with a user limited to 2 connections (MAX_USER_CONNECTIONS 2): a burst of requests beyond it is
// refused at connect time — MySQL 8.4 reports the per-account limit as ER_USER_LIMIT_REACHED (1226); the global
// max_user_connections variable gives ER_TOO_MANY_USER_CONNECTIONS (1203). Connect retry turns that into
// successes, or into a clean FCT_E122 once the bounded retries are spent.
const EXHAUSTED = new Set(['ER_USER_LIMIT_REACHED', 'ER_TOO_MANY_USER_CONNECTIONS'])

if (!(await dockerAvailable())) {
  describe('mysql connect retry and registry: real server', () => {
    if (process.env.FCT_REQUIRE_DOCKER === '1') {
      it('needs docker (FCT_REQUIRE_DOCKER=1)', () => {
        throw new Error('FCT_REQUIRE_DOCKER=1 but the docker daemon is not reachable')
      })
    } else {
      it.skip('skipped: the docker daemon is not reachable')
    }
  })
} else {
  describe('mysql connect retry and registry: real server', () => {
    let engine: RunningEngine
    const password = randomBytes(9).toString('hex')
    // 'burst' is new, so its first caching_sha2_password login needs the server's RSA key; the test server has no
    // trusted TLS, and mysql2 ≥ 3.26 only fetches that key in clear text on explicit opt-in (loopback only here).
    const keyRetrieval = { driverOptions: { allowPublicKeyRetrieval: true } }
    const limited = (connectRetry?: ConnectRetry) =>
      createDatabaseManager(
        defineDatabaseConfig({
          default: 'main',
          connections: {
            main: mysql({ host: engine.host, port: engine.port, user: 'burst', password, database: engine.database, pool: { max: 10 }, ...keyRetrieval, ...(connectRetry === undefined ? {} : { connectRetry }) }),
          },
        }),
      )

    before(async () => {
      engine = await startEngine('mysql')
      const root = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: mysql({ url: engine.url }) } }))
      await root.rawQuery(`create user 'burst'@'%' identified by '${password}' with max_user_connections 2`)
      await root.rawQuery(`grant all on ${engine.database}.* to 'burst'@'%'`)
      await root.close()
    }, { timeout: 180_000 })
    after(async () => {
      await engine?.stop()
    }, { timeout: 60_000 })

    it('without retry, a burst beyond the user limit fails at connect (FCT_E070, ER_USER_LIMIT_REACHED)', async () => {
      const db = limited(false)
      try {
        await db.rawQuery('select 1') // opens the pool
        const results = await Promise.allSettled(Array.from({ length: 6 }, () => db.rawQuery('select sleep(0.3)')))
        const refused = results.filter((result) => result.status === 'rejected').map((result) => (result as PromiseRejectedResult).reason as { code?: string; meta?: { engineCode?: string } })
        assert.ok(refused.length > 0, 'some requests are refused without retry')
        for (const error of refused) {
          assert.equal(error.code, 'FCT_E070')
          assert.ok(EXHAUSTED.has(error.meta?.engineCode ?? ''), String(error.meta?.engineCode))
        }
      } finally {
        await db.close()
      }
    })

    it('with the default retry, the same burst succeeds (or fails cleanly with FCT_E122)', async () => {
      const db = limited()
      try {
        await db.rawQuery('select 1')
        const started = Date.now()
        const results = await Promise.allSettled(Array.from({ length: 6 }, () => db.rawQuery<{ v: number }>('select sleep(0.15) as v')))
        const ok = results.filter((result) => result.status === 'fulfilled').length
        const failed = results.filter((result) => result.status === 'rejected').map((result) => (result as PromiseRejectedResult).reason as { code?: string })
        assert.ok(ok > 2, `retry let more than the 2 allowed connections' worth of requests through (${ok}/6)`)
        for (const error of failed) assert.equal(error.code, 'FCT_E122')
        assert.ok(Date.now() - started < 5000)
      } finally {
        await db.close()
      }
    })

    it('when the limit stays exhausted, retries end in FCT_E122 (503) with the cause, within the budget', async () => {
      const holder = limited(false)
      const trxs: Transaction[] = []
      try {
        // Two open transactions hold both connections the user may have.
        trxs.push(await holder.transaction(), await holder.transaction())
        const db = limited({ attempts: 4, maxMs: 600 })
        try {
          const started = Date.now()
          await assert.rejects(db.rawQuery('select 1'), (error: { code?: string; status?: number; meta?: { attempts?: number }; cause?: { code?: string } }) => {
            assert.equal(error.code, 'FCT_E122')
            assert.equal(error.status, 503)
            // Retries stop at `attempts` or once the next wait no longer fits in `maxMs`, whichever comes first:
            // a slow connect (a busy CI host) can spend the 600 ms budget before the fourth attempt. The exact
            // attempt count for a given clock is covered by the fake-clock tests of withConnectRetry.
            const attempts = error.meta?.attempts ?? 0
            assert.ok(attempts >= 1 && attempts <= 4, `attempts within 1..4, got ${attempts}`)
            assert.ok(EXHAUSTED.has(error.cause?.code ?? ''), String(error.cause?.code))
            return true
          })
          assert.ok(Date.now() - started < 3000, 'bounded by maxMs plus connect round trips')
        } finally {
          await db.close()
        }
      } finally {
        for (const trx of trxs) await trx.rollback()
        await holder.close()
      }
    })

    it('a query that failed after it was sent is not retried', async () => {
      const db = limited()
      try {
        await db.rawQuery('create table if not exists once_only (id int primary key)')
        await db.rawQuery('insert into once_only values (1)')
        await assert.rejects(db.rawQuery('insert into once_only values (1)'), { code: 'FCT_E071' })
        assert.equal((await db.rawQuery<{ n: number }>('select count(*) as n from once_only')).rows[0]!.n, 1)
      } finally {
        await db.close()
      }
    })

    it('the registry connects to a real MySQL by an allowed IP, and refuses it otherwise', async () => {
      const registry = createConnectionRegistry({ allowedHosts: ['127.0.0.1'], poolSize: 2, mysql: keyRetrieval })
      const refusing = createConnectionRegistry()
      try {
        const db = registry.get({ host: engine.host, port: engine.port, user: 'burst', password, database: engine.database })
        assert.equal((await db.rawQuery<{ one: number }>('select 1 as one')).rows[0]!.one, 1)
        const rows: number[] = []
        for await (const row of db.stream<{ n: number }>('select 1 as n union all select 2')) rows.push(Number(row.n))
        assert.deepEqual(rows, [1, 2])
        assert.equal(registry.size, 1)
        assert.throws(() => refusing.get({ host: engine.host, port: engine.port, user: 'burst', password }), { code: 'FCT_E123' })
      } finally {
        await registry.closeAll()
        await refusing.closeAll()
      }
    })

    it('registry pools take mysql() settings (timezone), and the settings cannot redirect the pool', async () => {
      const registry = createConnectionRegistry({
        allowedHosts: ['127.0.0.1'],
        poolSize: 2,
        // `url` and `host` here are ignored: only the vetted spec chooses the target (untyped callers included).
        mysql: { timezone: '+07:00', ...keyRetrieval, ...({ url: 'mysql://evil@203.0.113.9:3306/x', host: '203.0.113.9' } as object) },
      })
      try {
        const db = registry.get({ host: engine.host, port: engine.port, user: 'burst', password, database: engine.database })
        const row = (await db.rawQuery<{ tz: string; drift: number }>('select @@session.time_zone as tz, timestampdiff(minute, utc_timestamp(), now()) as drift')).rows[0]!
        assert.equal(row.tz, '+07:00')
        assert.equal(Number(row.drift), 420)
      } finally {
        await registry.closeAll()
      }
    })

    it('the registry pins a hostname to the vetted address (a later DNS answer cannot redirect the pool)', async () => {
      let answer = '127.0.0.1'
      const registry = createConnectionRegistry({
        allowedHosts: ['client-db.test', '127.0.0.0/8'],
        resolve: async () => [{ address: answer, family: 4 }],
        mysql: keyRetrieval,
      })
      try {
        const db = registry.get({ host: 'client-db.test', port: engine.port, user: 'burst', password, database: engine.database })
        assert.equal((await db.rawQuery<{ one: number }>('select 1 as one')).rows[0]!.one, 1)
        // A rebinding answer after the first connect changes nothing: new connections of the pool use the vetted address.
        answer = '10.255.255.1'
        const both = await Promise.all([db.rawQuery('select sleep(0.05)'), db.rawQuery('select sleep(0.05)')])
        assert.equal(both.length, 2)
        // A new pool vets again, and is refused.
        await assert.rejects(registry.get({ host: 'client-db.test', port: engine.port, user: 'burst', password, database: 'other' }).rawQuery('select 1'), { code: 'FCT_E123' })
      } finally {
        await registry.closeAll()
      }
    })
  })
}
