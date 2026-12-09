import { strict as assert } from 'node:assert'
import { existsSync } from '@factoria-js/support/fs'
import { describe, it } from 'node:test'
import { Env, defineEnv, loadEnv } from '@factoria-js/core'
import type { StandardSchemaV1 } from '@factoria-js/core'
import { connectionSpecSchema, createDatabaseManager, databaseEnv, defineDatabaseConfig, rowOf, sqlite } from '../src/index.ts'
import type { ConnectionSpec, Row } from '../src/index.ts'
import { tempSqliteDatabase } from '../src/conformance/index.ts'

const PASSWORD = 'pa55-W0rd-never-in-messages'

/** The error code and the offending column, without ever the value. */
function refusal(read: () => unknown): { code: string; column: unknown; message: string } {
  try {
    read()
  } catch (error) {
    const failure = error as { code: string; meta: { column: unknown }; message: string }
    return { code: failure.code, column: failure.meta.column, message: failure.message }
  }
  assert.fail('expected the reader to throw')
}

describe('rowOf readers', () => {
  const row: Row = {
    text: 'abc',
    count: 42,
    big: 9007199254740993n,
    small: 7n,
    decimal: '3.5',
    padded: ' 12 ',
    flag: true,
    zero: 0,
    one: 1n,
    textOne: '1',
    textZero: '0',
    when: Temporal.Instant.from('2026-11-25T00:00:00Z'),
    nothing: null,
  }
  const reader = rowOf(row)

  it('string accepts text, numbers and bigints, and refuses null or missing keys', () => {
    assert.equal(reader.string('text'), 'abc')
    assert.equal(reader.string('count'), '42')
    assert.equal(reader.string('big'), '9007199254740993')
    assert.equal(refusal(() => reader.string('nothing')).code, 'FCT_E075')
    assert.equal(refusal(() => reader.string('missing')).column, 'missing')
    assert.equal(refusal(() => rowOf({ flag: true }).string('flag')).column, 'flag')
  })

  it('number accepts numbers, safe bigints and finite numeric text, and refuses the rest', () => {
    assert.equal(reader.number('count'), 42)
    assert.equal(reader.number('small'), 7)
    assert.equal(reader.number('decimal'), 3.5)
    assert.equal(reader.number('padded'), 12)
    assert.equal(refusal(() => reader.number('big')).code, 'FCT_E075')
    assert.equal(refusal(() => reader.number('text')).column, 'text')
    assert.equal(refusal(() => rowOf({ n: Number.NaN }).number('n')).column, 'n')
    assert.equal(refusal(() => rowOf({ n: 'Infinity' }).number('n')).column, 'n')
  })

  it('bool accepts booleans, 0 and 1 as number, bigint or text, and refuses other values', () => {
    assert.equal(reader.bool('flag'), true)
    assert.equal(reader.bool('zero'), false)
    assert.equal(reader.bool('one'), true)
    assert.equal(reader.bool('textOne'), true)
    assert.equal(reader.bool('textZero'), false)
    assert.equal(refusal(() => reader.bool('count')).column, 'count')
    assert.equal(refusal(() => reader.bool('text')).column, 'text')
  })

  it('instant accepts a Temporal.Instant and refuses anything else, including text', () => {
    assert.equal(reader.instant('when'), row.when)
    assert.equal(refusal(() => rowOf({ at: '2026-11-25T00:00:00Z' }).instant('at')).column, 'at')
  })

  it('optional readers return null for null or missing and otherwise read the value', () => {
    assert.equal(reader.optional.string('nothing'), null)
    assert.equal(reader.optional.number('missing'), null)
    assert.equal(reader.optional.bool('nothing'), null)
    assert.equal(reader.optional.instant('nothing'), null)
    assert.equal(reader.optional.number('count'), 42)
    assert.equal(refusal(() => reader.optional.bool('count')).column, 'count')
  })

  it('an error message never carries the value', () => {
    const secret = 'top-secret-value-xyz'
    const failure = refusal(() => rowOf({ n: secret }).number('n'))
    assert.equal(failure.message.includes(secret), false)
  })
})

describe('databaseEnv', () => {
  it('keys equal the variable names databaseFromEnv reads, with and without a prefix', () => {
    assert.deepEqual(Object.keys(databaseEnv()).toSorted(), ['DATABASE_URL', 'DB_CONNECTION', 'DB_DATABASE', 'DB_HOST', 'DB_PASSWORD', 'DB_POOL_MAX', 'DB_PORT', 'DB_USERNAME'])
    assert.deepEqual(Object.keys(databaseEnv({ prefix: 'ARCHIVE_' })).toSorted(), ['ARCHIVE_CONNECTION', 'ARCHIVE_DATABASE', 'ARCHIVE_HOST', 'ARCHIVE_PASSWORD', 'ARCHIVE_POOL_MAX', 'ARCHIVE_PORT', 'ARCHIVE_URL', 'ARCHIVE_USERNAME'])
  })

  it('a defineEnv built from it parses a sample env, and marks the password secret', () => {
    const definition = defineEnv({ ...databaseEnv(), APP_NAME: Env.string({ default: 'app' }) })
    const parsed = loadEnv(definition, {
      rootDir: '.',
      files: false,
      processEnv: { DB_CONNECTION: 'postgres', DB_HOST: 'db', DB_PORT: '5432', DB_PASSWORD: PASSWORD, DB_POOL_MAX: '20' },
    })
    assert.equal(parsed.DB_CONNECTION, 'postgres')
    assert.equal(parsed.DB_PORT, 5432)
    assert.equal(parsed.DB_POOL_MAX, 20)
    assert.equal(parsed.APP_NAME, 'app')
    assert.equal(databaseEnv().DB_PASSWORD.secret, true)
    assert.equal(databaseEnv().DATABASE_URL.secret, true)
  })

  it('refuses a port outside 1 to 65535 and never shows the password in the error', () => {
    const definition = defineEnv({ ...databaseEnv() })
    assert.throws(
      () => loadEnv(definition, { rootDir: '.', files: false, processEnv: { DB_PORT: '70000', DB_PASSWORD: PASSWORD } }),
      (error: Error) => {
        assert.match(error.message, /DB_PORT/)
        assert.equal(error.message.includes(PASSWORD), false)
        return true
      },
    )
    for (const badPool of ['0', '-2', '1.5', 'abc']) {
      assert.throws(
        () => loadEnv(definition, { rootDir: '.', files: false, processEnv: { DB_POOL_MAX: badPool } }),
        /DB_POOL_MAX/,
      )
    }
  })
})

// The schema validates synchronously; the cast narrows the Standard Schema union for the assertions.
const validate = (value: unknown) => connectionSpecSchema['~standard'].validate(value) as StandardSchemaV1.Result<ConnectionSpec>

describe('connectionSpecSchema', () => {
  it('accepts a good spec and drops unknown keys', () => {
    const result = validate({ host: 'db.client.example', port: 5432, database: 'sales', user: 'reader', password: PASSWORD, ssl: true, engine: 'postgres', extra: 'x' })
    assert.ok(result.issues === undefined)
    assert.deepEqual(result.value, { host: 'db.client.example', port: 5432, database: 'sales', user: 'reader', password: PASSWORD, ssl: true, engine: 'postgres' })
  })

  it('refuses a bad host and a bad port, each with its field path', () => {
    const badHost = validate({ host: 'db host', password: PASSWORD })
    assert.deepEqual(badHost.issues?.map((issue) => issue.path), [['host']])
    const emptyHost = validate({ host: '' })
    assert.deepEqual(emptyHost.issues?.map((issue) => issue.path), [['host']])
    const badPort = validate({ host: 'db.example', port: 70000 })
    assert.deepEqual(badPort.issues?.map((issue) => issue.path), [['port']])
    const fractionPort = validate({ host: 'db.example', port: 5432.5 })
    assert.deepEqual(fractionPort.issues?.map((issue) => issue.path), [['port']])
  })

  it('refuses a non-object', () => {
    assert.ok(validate('db.example').issues !== undefined)
    assert.ok(validate(null).issues !== undefined)
  })

  it('no issue message contains the password', () => {
    const cases = [
      { host: 'bad host', password: PASSWORD },
      { host: 'db.example', port: 0, password: PASSWORD },
      { host: 'db.example', password: 'x'.repeat(1025) + PASSWORD },
      { host: 'db.example', ssl: PASSWORD, password: PASSWORD },
      { host: 'db.example', database: 'd'.repeat(256), password: PASSWORD },
    ]
    for (const value of cases) {
      for (const issue of validate(value).issues ?? []) assert.equal(issue.message.includes(PASSWORD), false)
    }
  })
})

describe('tempSqliteDatabase', () => {
  it('runs a query, a second connection sees the row, and the directory is gone after close', async () => {
    const temp = await tempSqliteDatabase({ prefix: 'batch-a-' })
    const folder = temp.file.slice(0, temp.file.lastIndexOf('/'))
    await temp.db.rawQuery('create table notes (id integer primary key, body text)')
    await temp.db.rawQuery('insert into notes (id, body) values (?, ?)', [1, 'hello'])

    const second = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: temp.file }) } }))
    const seen = await second.rawQuery<{ body: string }>('select body from notes where id = ?', [1])
    assert.equal(seen.rows[0]?.body, 'hello')
    await second.close()

    await temp.close()
    assert.equal(existsSync(folder), false)
    await temp.close()
  })

  it('disposes with await using', async () => {
    let folder = ''
    {
      await using temp = await tempSqliteDatabase()
      folder = temp.file.slice(0, temp.file.lastIndexOf('/'))
      assert.equal(existsSync(folder), true)
    }
    assert.equal(existsSync(folder), false)
  })
})
