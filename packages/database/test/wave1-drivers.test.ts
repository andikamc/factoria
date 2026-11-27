import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { databaseFromEnv, jsonRow, jsonValue, postgresDialect } from '../src/index.ts'

describe('databaseFromEnv: names, empty values, prefix and pool (no server)', () => {
  it('keeps the default variable names', () => {
    const config = databaseFromEnv({ DB_CONNECTION: 'postgres', DB_HOST: 'pg', DB_PORT: '5433', DB_DATABASE: 'app', DB_USERNAME: 'u', DB_PASSWORD: 'p' })
    assert.deepEqual(config.options, { host: 'pg', port: 5433, database: 'app', user: 'u', password: 'p' })
  })

  it('treats empty variables as unset', () => {
    const config = databaseFromEnv({ DB_CONNECTION: 'mysql', DB_HOST: '', DB_PORT: '', DB_DATABASE: 'app', DB_USERNAME: '', DB_PASSWORD: '' })
    assert.deepEqual(config.options, { database: 'app' })
    assert.deepEqual(databaseFromEnv({ DB_CONNECTION: '', DATABASE_URL: '' }).options, { file: 'storage/app.db' })
    assert.equal(databaseFromEnv({ DB_CONNECTION: '', DATABASE_URL: 'postgres://u:p@pg/app' }).dialect, postgresDialect)
  })

  it('reads prefixed names when a prefix is given, and ignores the plain names', () => {
    const env = { ARCHIVE_CONNECTION: 'postgres', ARCHIVE_HOST: 'archive', ARCHIVE_PORT: '5544', ARCHIVE_DATABASE: 'old', ARCHIVE_USERNAME: 'r', ARCHIVE_PASSWORD: 'x', DB_HOST: 'main' }
    const config = databaseFromEnv(env, { prefix: 'ARCHIVE_' })
    assert.deepEqual(config.options, { host: 'archive', port: 5544, database: 'old', user: 'r', password: 'x' })
  })

  it('names the prefixed variable in error messages', () => {
    assert.throws(() => databaseFromEnv({ ARCHIVE_CONNECTION: 'oracle' }, { prefix: 'ARCHIVE_' }), (error: unknown) => (error as Error).message.includes('ARCHIVE_CONNECTION="oracle"'))
    assert.throws(() => databaseFromEnv({ ARCHIVE_CONNECTION: 'mysql', ARCHIVE_PORT: 'abc' }, { prefix: 'ARCHIVE_' }), (error: unknown) => (error as Error).message.includes('ARCHIVE_PORT="abc"'))
  })

  it('passes the pool option to the server engines and ignores it for SQLite', () => {
    assert.deepEqual(databaseFromEnv({ DB_CONNECTION: 'mysql', DB_HOST: 'db' }, { pool: { max: 4 } }).options, { host: 'db', pool: { max: 4 } })
    assert.deepEqual(databaseFromEnv({ DATABASE_URL: 'postgres://u:p@pg/app' }, { pool: { max: 4 } }).options, { url: 'postgres://u:p@pg/app', pool: { max: 4 } })
    assert.deepEqual(databaseFromEnv({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:' }, { pool: { max: 4 } }).options, { file: ':memory:' })
  })

  it('passes the json option to every engine, and leaves it out when not given', () => {
    assert.deepEqual(databaseFromEnv({ DB_CONNECTION: 'mysql', DB_HOST: 'db' }, { json: 'object' }).options, { host: 'db', json: 'object' })
    assert.deepEqual(databaseFromEnv({ DATABASE_URL: 'postgres://u:p@pg/app' }, { json: 'object' }).options, { url: 'postgres://u:p@pg/app', json: 'object' })
    assert.deepEqual(databaseFromEnv({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:' }, { json: 'object' }).options, { file: ':memory:', json: 'object' })
    assert.deepEqual(databaseFromEnv({ DB_CONNECTION: 'mysql', DB_HOST: 'db' }).options, { host: 'db' })
  })

  it('works with a prefix for SQLite and for the URL', () => {
    assert.deepEqual(databaseFromEnv({ ARCHIVE_CONNECTION: 'sqlite', ARCHIVE_DATABASE: ':memory:' }, { prefix: 'ARCHIVE_' }).options, { file: ':memory:' })
    assert.deepEqual(databaseFromEnv({ ARCHIVE_URL: 'postgres://u:p@pg/old' }, { prefix: 'ARCHIVE_' }).options, { url: 'postgres://u:p@pg/old' })
  })

  it('reads DB_POOL_MAX and prefixed POOL_MAX into pool.max for server engines', () => {
    assert.deepEqual(databaseFromEnv({ DB_CONNECTION: 'postgres', DB_HOST: 'pg', DB_POOL_MAX: '25' }).options, { host: 'pg', pool: { max: 25 } })
    assert.deepEqual(databaseFromEnv({ ARCHIVE_CONNECTION: 'mysql', ARCHIVE_HOST: 'db', ARCHIVE_POOL_MAX: '12' }, { prefix: 'ARCHIVE_' }).options, { host: 'db', pool: { max: 12 } })
    assert.deepEqual(databaseFromEnv({ DB_CONNECTION: 'mysql', DB_HOST: 'db', DB_POOL_MAX: '25' }, { pool: { max: 4 } }).options, { host: 'db', pool: { max: 4 } })
    assert.deepEqual(databaseFromEnv({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:', DB_POOL_MAX: '25' }).options, { file: ':memory:' })
    for (const bad of ['0', '-1', '2.5', 'abc']) {
      assert.throws(() => databaseFromEnv({ DB_CONNECTION: 'postgres', DB_POOL_MAX: bad }), (error: unknown) => (error as Error).message.includes(`DB_POOL_MAX="${bad}"`))
      assert.throws(() => databaseFromEnv({ ARCHIVE_CONNECTION: 'mysql', ARCHIVE_POOL_MAX: bad }, { prefix: 'ARCHIVE_' }), (error: unknown) => (error as Error).message.includes(`ARCHIVE_POOL_MAX="${bad}"`))
    }
  })
})

describe('jsonValue and jsonRow', () => {
  it('converts each value type the way reports serialize does', () => {
    assert.equal(jsonValue(12345678901234567890n), '12345678901234567890')
    assert.equal(jsonValue(Temporal.Instant.from('2026-11-05T17:30:00Z')), '2026-11-05T17:30:00Z')
    assert.equal(jsonValue(Temporal.PlainDate.from('2026-11-23')), '2026-11-23')
    assert.equal(jsonValue(Temporal.PlainDateTime.from('2026-11-23T13:00:00')), '2026-11-23T13:00:00')
    assert.equal(jsonValue(new Uint8Array([104, 105])), 'aGk=')
    assert.equal(jsonValue('text'), 'text')
    assert.equal(jsonValue(7), 7)
    assert.equal(jsonValue(null), null)
    assert.equal(jsonValue(true), true)
  })

  it('maps every value of a row and keeps its keys', () => {
    const row = { id: 1n, at: Temporal.PlainDate.from('2026-11-23'), data: new Uint8Array([1]), note: null, total: 2.5 }
    assert.deepEqual(jsonRow(row), { id: '1', at: '2026-11-23', data: 'AQ==', note: null, total: 2.5 })
    assert.deepEqual(Object.keys(jsonRow(row)), Object.keys(row))
  })
})
