import { strict as assert } from 'node:assert'
import { mkdtempSync, existsSync, readdirSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { backupDatabase, createQueryBuilder, mysql, postgres, sqlite, sqliteDialect, mysqlDialect, postgresDialect, createSchemaBuilder } from '../src/index.ts'
import type { BackupExecFile, Runner } from '../src/index.ts'
import { tempSqliteDatabase } from '../src/conformance/temp-sqlite.ts'

describe('row locks and dialect SQL (batch 5)', () => {
  it('compiles FOR UPDATE / FOR SHARE with PostgreSQL modifiers', () => {
    const runner = { dialect: postgresDialect, query: async () => ({ rows: [], rowCount: 0, insertId: undefined }), stream: () => ({ async *[Symbol.asyncIterator]() {} }) } as unknown as Runner
    const builder = createQueryBuilder(runner, 'users').where('id', 1)
    assert.equal(builder.forUpdate({ skipLocked: true }).toSQL().sql.endsWith('for update skip locked'), true)
    assert.equal(builder.forShare({ noWait: true }).toSQL().sql.endsWith('for share nowait'), true)
    assert.equal(builder.forUpdate({ of: 'users' }).toSQL().sql.endsWith('for update of "users"'), true)
  })

  it('rejects skipLocked together with noWait', () => {
    const runner = { dialect: postgresDialect, query: async () => ({ rows: [], rowCount: 0, insertId: undefined }), stream: () => ({ async *[Symbol.asyncIterator]() {} }) } as unknown as Runner
    assert.throws(() => createQueryBuilder(runner, 'users').forUpdate({ skipLocked: true, noWait: true }), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E075')
  })

  it('keeps row locks out of count subqueries', () => {
    const seen: string[] = []
    const runner = {
      dialect: postgresDialect,
      query: async (sql: string) => {
        seen.push(sql)
        return { rows: [{ aggregate: 0 }], rowCount: 1, insertId: undefined }
      },
      stream: () => ({ async *[Symbol.asyncIterator]() {} }),
    } as unknown as Runner
    void createQueryBuilder(runner, 'users').forUpdate().count()
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.includes('for update'), false)
  })

  it('compiles SQLite row locks to nothing, because the engine has one writer', () => {
    assert.equal(sqliteDialect.rowLock?.('update', {}), '')
  })
})

describe('enums and vectors (schema DDL)', () => {
  const db = { dialect: postgresDialect, query: async () => ({ rows: [], rowCount: 0, insertId: undefined }), stream: () => ({ async *[Symbol.asyncIterator]() {} }) } as never

  it('creates and drops PostgreSQL enum types', () => {
    const schema = createSchemaBuilder(postgresDialect, db)
    schema.createEnum('status', ['draft', 'live']).addEnumValue('status', 'archived', { after: 'live' }).dropEnum('status')
    assert.deepEqual(schema.toSQL(), [
      'create type "status" as enum (\'draft\', \'live\')',
      'alter type "status" add value \'archived\' after \'live\'',
      'drop type "status"',
    ])
  })

  it('uses the enum type for an enum column and refuses one without a type', () => {
    const schema = createSchemaBuilder(postgresDialect, db)
    schema.createTable('posts', (table) => {
      table.enum('state', { enumType: 'status' })
    })
    assert.match(schema.toSQL()[0] ?? '', /"state" "status"/)
    assert.throws(
      () => createSchemaBuilder(postgresDialect, db).createTable('posts', (table) => table.enum('state', {})),
      (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E075',
    )
  })

  it('creates a pgvector column with dimensions and refuses an out-of-range size', () => {
    const schema = createSchemaBuilder(postgresDialect, db)
    schema.createTable('items', (table) => {
      table.vector('embedding', 3)
    })
    assert.match(schema.toSQL()[0] ?? '', /"embedding" vector\(3\)/)
    assert.throws(
      () => createSchemaBuilder(postgresDialect, db).createTable('items', (table) => table.vector('embedding', 0)),
      (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E075',
    )
  })

  it('refuses enum operations on MySQL and SQLite with FCT_E075', () => {
    const mysqlDb = { dialect: mysqlDialect, query: async () => ({ rows: [], rowCount: 0, insertId: undefined }), stream: () => ({ async *[Symbol.asyncIterator]() {} }) } as never
    assert.throws(
      () => createSchemaBuilder(mysqlDialect, mysqlDb).createEnum('status', ['a']),
      (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E075',
    )
    assert.throws(
      () => createSchemaBuilder(sqliteDialect, { dialect: sqliteDialect, query: async () => ({ rows: [], rowCount: 0, insertId: undefined }), stream: () => ({ async *[Symbol.asyncIterator]() {} }) } as never).createEnum('status', ['a']),
      (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E075',
    )
  })

  it('refuses vector distance queries outside PostgreSQL', () => {
    const runner = { dialect: sqliteDialect, query: async () => ({ rows: [], rowCount: 0, insertId: undefined }), stream: () => ({ async *[Symbol.asyncIterator]() {} }) } as unknown as Runner
    assert.throws(
      () => createQueryBuilder(runner, 'items').orderByVectorDistance('embedding', [1, 2, 3]),
      (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E075',
    )
  })
})

describe('SQLite behaviour and backups', () => {
  let temp: Awaited<ReturnType<typeof tempSqliteDatabase>>
  let dir: string

  before(async () => {
    temp = await tempSqliteDatabase({ prefix: 'fct-batch5-' })
    dir = mkdtempSync(join(tmpdir(), 'fct-batch5-out-'))
    await temp.db.rawQuery('create table notes (id integer primary key, body text)')
    await temp.db.rawQuery("insert into notes (body) values ('hello')")
  })

  after(async () => {
    await temp.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('copies a SQLite database with VACUUM INTO and keeps only the newest dumps', async () => {
    const config = sqlite({ file: temp.file })
    const times = [new Date('2026-11-30T08:00:00Z'), new Date('2026-11-30T09:00:00Z'), new Date('2026-11-30T10:00:00Z')]
    let index = 0
    const outputs: string[] = []
    for (let step = 0; step < times.length; step++) {
      const result = await backupDatabase({ name: 'main', config, output: dir, keep: 2, now: () => times[index++]! })
      outputs.push(result.file)
    }
    const remaining = readdirSync(dir).filter((file) => file.startsWith('main-')).toSorted()
    assert.equal(remaining.length, 2)
    assert.equal(existsSync(outputs[0]!), false)
    assert.equal(existsSync(outputs[2]!), true)
  })

  it('refuses an in-memory SQLite database', async () => {
    await assert.rejects(
      backupDatabase({ name: 'mem', config: sqlite({ file: ':memory:' }), output: dir }),
      (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E162',
    )
  })
})

const fixedNow = (): Date => new Date('2026-11-30T12:00:00Z')

const missingProgram: BackupExecFile = async () => {
  throw Object.assign(new Error('spawn pg_dump ENOENT'), { code: 'ENOENT' })
}

describe('backupDatabase() with an injected execFile', () => {
  let dir: string

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'fct-batch5-fake-'))
  })

  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })


  it('passes the password through the environment, never in argv', async () => {
    const calls: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = []
    const execFile: BackupExecFile = async (file, args, options) => {
      calls.push({ file, args, env: options.env })
      writeFileSync(args.find((arg) => arg.startsWith('--file='))!.slice('--file='.length), 'dump')
    }
    const config = postgres({ host: 'db.local', port: 5432, user: 'fct', password: 'pa55', database: 'app' })
    const result = await backupDatabase({ name: 'main', config, output: dir, execFile, now: fixedNow })
    assert.equal(calls[0]?.file, 'pg_dump')
    assert.equal(calls[0]?.env.PGPASSWORD, 'pa55')
    assert.equal(calls[0]?.args.some((arg) => arg.includes('pa55')), false)
    assert.equal(result.file, join(dir, 'main-20261130-120000000.sql'))
  })

  it('runs mysqldump with MYSQL_PWD and the configured binary', async () => {
    const calls: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = []
    const execFile: BackupExecFile = async (file, args, options) => {
      calls.push({ file, args, env: options.env })
      writeFileSync(args.find((arg) => arg.startsWith('--result-file='))!.slice('--result-file='.length), 'dump')
    }
    const config = mysql({ host: 'mysql.local', user: 'fct', password: 'secret', database: 'app' })
    await backupDatabase({ name: 'store', config, output: dir, binary: 'mariadb-dump', execFile, now: fixedNow })
    assert.equal(calls[0]?.file, 'mariadb-dump')
    assert.equal(calls[0]?.env.MYSQL_PWD, 'secret')
    assert.equal(calls[0]?.args.some((arg) => arg.includes('secret')), false)
  })

  it('reports a missing dump program as FCT_E162 and removes the partial file', async () => {
    const config = postgres({ host: 'db.local', database: 'app' })
    await assert.rejects(
      backupDatabase({ name: 'missing', config, output: dir, execFile: missingProgram, now: () => new Date('2026-11-30T13:00:00Z') }),
      (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E162' && /not installed/.test(error.message),
    )
    assert.equal(existsSync(join(dir, 'missing-20261130-130000000.sql')), false)
  })

  it('refuses a connection name that is not a plain name', async () => {
    await assert.rejects(
      backupDatabase({ name: '../etc', config: postgres({ database: 'app' }), output: dir }),
      (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E075',
    )
  })

  it('refuses a database name that starts with a dash, so the dump tool never reads it as an option', async () => {
    await assert.rejects(
      backupDatabase({ name: 'dash', config: mysql({ database: '--all-databases' }), output: dir, execFile: async () => undefined }),
      (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E162',
    )
  })
})
