import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig } from '../src/index.ts'
import { mysql } from '../src/drivers/index.ts'
import type { MysqlOptions } from '../src/drivers/index.ts'
import { temporalZone } from '../src/drivers/mysql.ts'
import { mysqlDialect, mysqlDialectFor } from '../src/dialects/mysql.ts'
import { dockerAvailable, startEngine } from '../src/conformance/engines.ts'
import type { RunningEngine } from '../src/conformance/engines.ts'

// Apps that connect to existing MySQL databases (reports, exports) need the server's own time zone:
// their queries use NOW(), CURDATE() and TIMESTAMP columns in local time. mysql({ timezone }) chooses it.

describe('mysql timezone: value conversion (no server)', () => {
  it('UTC keeps the default dialect byte for byte', () => {
    const instant = Temporal.Instant.from('2026-11-05T17:30:00Z')
    assert.equal(mysqlDialectFor('UTC').toDriver(instant), mysqlDialect.toDriver(instant))
    assert.equal(mysqlDialect.toDriver(instant), '2026-11-05 17:30:00.000000')
  })

  it('+07:00 writes and reads TIMESTAMP as wall time in that zone', () => {
    const wib = mysqlDialectFor('+07:00')
    const instant = Temporal.Instant.from('2026-11-05T17:30:00Z')
    assert.equal(wib.toDriver(instant), '2026-11-06 00:30:00.000000')
    assert.equal(String(wib.fromDriver('2026-11-06 00:30:00', 'timestamptz')), '2026-11-05T17:30:00Z')
    // DATETIME and DATE are zone-less: unchanged by the session zone.
    assert.equal(String(wib.fromDriver('2026-11-06 00:30:00', 'datetime')), '2026-11-06T00:30:00')
  })

  it('returns zero and invalid dates as their text instead of failing the query', () => {
    for (const dialect of [mysqlDialect, mysqlDialectFor('+07:00')]) {
      for (const text of ['0000-00-00', '2026-00-15', '2026-11-00']) assert.equal(dialect.fromDriver(text, 'date'), text)
      assert.equal(dialect.fromDriver('0000-00-00 00:00:00', 'datetime'), '0000-00-00 00:00:00')
      assert.equal(dialect.fromDriver('0000-00-00 00:00:00', 'timestamptz'), '0000-00-00 00:00:00')
    }
    // Valid values still convert to Temporal.
    assert.equal(String(mysqlDialect.fromDriver('2026-11-23', 'date')), '2026-11-23')
    assert.equal(String(mysqlDialect.fromDriver('2026-11-23 13:00:00', 'datetime')), '2026-11-23T13:00:00')
    assert.equal(String(mysqlDialect.fromDriver('2026-11-23 13:00:00', 'timestamptz')), '2026-11-23T13:00:00Z')
  })

  it('maps what MySQL reports to a Temporal zone, and refuses an abbreviation it cannot convert', () => {
    assert.equal(temporalZone('+00:00', 'UTC'), 'UTC')
    assert.equal(temporalZone('SYSTEM', 'UTC'), 'UTC')
    assert.equal(temporalZone('+07:00', 'UTC'), '+07:00')
    assert.equal(temporalZone('Asia/Jakarta', 'UTC'), 'Asia/Jakarta')
    assert.throws(() => temporalZone('SYSTEM', 'WIB'), { code: 'FCT_E070' })
  })

  it('rejects a timezone that is not an offset, Z, a zone name or "server"', async () => {
    const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: mysql({ host: '127.0.0.1', port: 1, timezone: "+07:00'; drop table x; --" }) } }))
    await assert.rejects(manager.rawQuery('select 1'), (error: { code?: string; cause?: { message?: string } }) => error.code === 'FCT_E070')
    await manager.close()
  })

  it('refuses driverOptions that would change how values are converted', async () => {
    for (const key of ['dateStrings', 'timezone', 'multipleStatements']) {
      const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: mysql({ host: '127.0.0.1', port: 1, driverOptions: { [key]: true } }) } }))
      await assert.rejects(manager.rawQuery('select 1'), { code: 'FCT_E070' }, key)
      await manager.close()
    }
  })
})

if (!(await dockerAvailable())) {
  describe('mysql timezone: real server', () => {
    if (process.env.FCT_REQUIRE_DOCKER === '1') {
      it('needs docker (FCT_REQUIRE_DOCKER=1)', () => {
        throw new Error('FCT_REQUIRE_DOCKER=1 but the docker daemon is not reachable')
      })
    } else {
      it.skip('skipped: the docker daemon is not reachable')
    }
  })
} else {
  describe('mysql timezone: real server', () => {
    let engine: RunningEngine
    const open = (options: Partial<MysqlOptions>) =>
      createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: mysql({ url: engine.url, ...options }) } }))

    before(async () => {
      engine = await startEngine('mysql')
      const setup = open({})
      await setup.rawQuery('create table stamps (id int primary key, at timestamp(6) not null)')
      // 2026-11-05T17:30:00Z, stored by a UTC session.
      await setup.rawQuery("insert into stamps values (1, '2026-11-05 17:30:00')")
      await setup.close()
    }, { timeout: 180_000 })
    after(async () => {
      await engine?.stop()
    }, { timeout: 60_000 })

    it('defaults to UTC sessions, as before', async () => {
      const db = open({})
      const row = (await db.rawQuery<{ tz: string; at: Temporal.Instant }>('select @@session.time_zone as tz, at from stamps')).rows[0]!
      assert.equal(row.tz, '+00:00')
      assert.equal(String(row.at), '2026-11-05T17:30:00Z')
      await db.close()
    })

    it('timezone +07:00 makes NOW() and TIMESTAMP text local, and still reads the same instant', async () => {
      const db = open({ timezone: '+07:00' })
      const { rows } = await db.rawQuery<{ tz: string; text: string; at: Temporal.Instant; drift: number }>(
        "select @@session.time_zone as tz, cast(at as char) as text, at, timestampdiff(minute, utc_timestamp(), now()) as drift from stamps",
      )
      assert.equal(rows[0]!.tz, '+07:00')
      assert.equal(rows[0]!.text, '2026-11-06 00:30:00.000000', 'the server shows the TIMESTAMP in local time')
      assert.equal(String(rows[0]!.at), '2026-11-05T17:30:00Z', 'the app still gets the same instant')
      assert.equal(Number(rows[0]!.drift), 420, 'NOW() is UTC+7')
      // Writing an instant lands on the same stored moment.
      await db.from('stamps').insert({ id: 2, at: Temporal.Instant.from('2026-11-05T17:30:00Z') })
      const utc = open({})
      const both = (await utc.rawQuery<{ at: Temporal.Instant }>('select at from stamps order by id')).rows.map((row) => String(row.at))
      assert.deepEqual(both, ['2026-11-05T17:30:00Z', '2026-11-05T17:30:00Z'])
      await utc.from('stamps').where('id', 2).delete()
      await utc.close()
      await db.close()
    })

    it('timezone "server" sends no SET and keeps the server zone', async () => {
      const db = open({ timezone: 'server' })
      const row = (await db.rawQuery<{ tz: string; at: Temporal.Instant }>('select @@session.time_zone as tz, at from stamps')).rows[0]!
      assert.equal(row.tz, 'SYSTEM', 'the mysql image runs in its system zone (UTC)')
      assert.equal(String(row.at), '2026-11-05T17:30:00Z')
      await db.close()
    })

    it('passes driverOptions through to mysql2', async () => {
      const db = open({ driverOptions: { connectAttributes: { program_name: 'fct-tz-test' } } })
      const { rows } = await db.rawQuery<{ value: string }>(
        "select attr_value as value from performance_schema.session_connect_attrs where attr_name = 'program_name' and processlist_id = connection_id()",
      )
      assert.equal(rows[0]?.value, 'fct-tz-test')
      await db.close()
    })
  })
}
