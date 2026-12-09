import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'
import { createTestApp } from '@factoria-js/testing'
import { createDatabaseManager, createMigrator, database, databaseFromEnv, defineDatabaseConfig, defineMigration, mysql, mysqlDialect, postgresDialect, sqlite, sqliteDialect } from '../src/index.ts'

const run = promisify(execFile)
const root = resolve(import.meta.dirname, '..')

describe('@factoria-js/database package', () => {
  it('an app that only uses SQLite never loads pg or mysql2', async () => {
    const script = `
      import { registerHooks } from 'node:module'
      const seen = []
      registerHooks({ resolve(specifier, context, next) { seen.push(specifier); return next(specifier, context) } })
      const { createDatabaseManager, defineDatabaseConfig, sqlite } = await import(${JSON.stringify(join(root, 'src/index.ts'))})
      const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
      const { rows } = await db.rawQuery('select 41 + 1 as answer')
      await db.close()
      const loaded = seen.filter((s) => s === 'pg' || s === 'mysql2' || s.startsWith('mysql2/') || s.startsWith('pg/'))
      console.log(JSON.stringify({ answer: rows[0].answer, loaded }))
    `
    const { stdout } = await run(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], { cwd: root })
    assert.deepEqual(JSON.parse(stdout.trim()), { answer: 42, loaded: [] })
  })

  it('the plugin binds db, runs queries and closes connections on shutdown', async () => {
    const test = await createTestApp({ plugins: [database({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })] })
    const db = test.app.container.make('db')
    assert.equal(Number((await db.rawQuery('select 1 as one')).rows[0]?.one), 1)
    let closed = 0
    const close = db.close.bind(db)
    db.close = async () => {
      closed++
      await close()
    }
    await test[Symbol.asyncDispose]()
    assert.equal(closed, 1, 'container disposal must close the manager')
  })

  it('the deploy check reports every connection', async () => {
    await using test = await createTestApp({ plugins: [database({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })] })
    const entry = test.app.extensions.get('check').find((candidate) => (candidate.args[0] as { id?: string }).id === 'database.connections')
    assert.ok(entry !== undefined)
    const check = entry.args[0] as { run: (context: unknown) => Promise<{ status: string; message?: string }> }
    assert.deepEqual(await check.run({ app: test.app, deploy: true }), { status: 'pass', message: '1 connection(s) answered' })
  })

  it('reads two engines from one manager (two SQLite files)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fct-db-'))
    try {
      const db = createDatabaseManager(
        defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, 'a.db') }), legacy: sqlite({ file: join(dir, 'b.db') }) } }),
      )
      await db.rawQuery('create table t (v text)')
      await db.connection('legacy').rawQuery('create table t (v text)')
      await db.from('t').insert({ v: 'main' })
      await db.connection('legacy').from('t').insert({ v: 'legacy' })
      assert.deepEqual([(await db.from('t').firstOrFail()).v, (await db.connection('legacy').from('t').firstOrFail()).v], ['main', 'legacy'])
      assert.deepEqual(db.names, ['main', 'legacy'])
      await db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('loads migrations from a directory in name order and rolls back by batch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fct-mig-'))
    const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    try {
      const api = JSON.stringify(join(root, 'src/index.ts'))
      writeFileSync(join(dir, '0001_users.ts'), `import { defineMigration } from ${api}\nexport default defineMigration({ up: ({ schema }) => { schema.createTable('users', (t) => { t.increments(); t.string('name') }) }, down: ({ schema }) => { schema.dropTable('users') } })\n`)
      writeFileSync(join(dir, '0002_posts.ts'), `import { defineMigration } from ${api}\nexport default defineMigration({ up: ({ schema }) => { schema.createTable('posts', (t) => { t.increments() }) }, down: ({ schema }) => { schema.dropTable('posts') } })\n`)
      const migrator = createMigrator({ database: db, migrations: dir })
      assert.deepEqual((await migrator.migrate()).ran, ['0001_users', '0002_posts'])
      assert.deepEqual((await migrator.migrate()).ran, [], 'nothing pending')
      const extra = createMigrator({
        database: db,
        migrations: { ...Object.fromEntries((await migrator.status()).map((s) => [s.name, () => import(join(dir, `${s.name}.ts`))])), '0003_tags': defineMigration({ up: ({ schema }) => void schema.createTable('tags', (t) => void t.increments()), down: ({ schema }) => void schema.dropTable('tags') }) },
      })
      await extra.migrate()
      assert.deepEqual((await extra.rollback()).ran, ['0003_tags'], 'rollback reverts only the last batch')
      assert.equal(await db.schema.hasTable('users'), true)
    } finally {
      await db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('engine choice (ADR 0011: SQLite default; ADR 0012: mysql is the one name for MySQL and MariaDB)', () => {
  it('databaseFromEnv() defaults to SQLite and maps every built-in engine', () => {
    const fallback = databaseFromEnv({})
    assert.equal(fallback.dialect, sqliteDialect, 'nothing set: SQLite')
    assert.deepEqual(fallback.options, { file: 'storage/app.db' })
    const my = databaseFromEnv({ DB_CONNECTION: 'mysql', DATABASE_URL: 'mysql://app:s3cret@db:3306/app' })
    assert.equal(my.dialect, mysqlDialect, 'mysql covers MySQL and MariaDB servers')
    assert.deepEqual(my.options, { url: 'mysql://app:s3cret@db:3306/app' })
    assert.equal(databaseFromEnv({ DB_CONNECTION: 'mysql' }).dialect, mysqlDialect)
    for (const name of ['postgres', 'pgsql', 'PostgreSQL']) assert.equal(databaseFromEnv({ DB_CONNECTION: name }).dialect, postgresDialect)
    const pg = databaseFromEnv({ DB_CONNECTION: 'postgres', DB_HOST: 'pg', DB_PORT: '5433', DB_DATABASE: 'app', DB_USERNAME: 'u', DB_PASSWORD: 'p' })
    assert.deepEqual(pg.options, { host: 'pg', port: 5433, database: 'app', user: 'u', password: 'p' })
    const lite = databaseFromEnv({ DB_CONNECTION: 'sqlite' })
    assert.equal(lite.dialect, sqliteDialect)
    assert.deepEqual(lite.options, { file: 'storage/app.db' })
    assert.deepEqual(databaseFromEnv({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:' }).options, { file: ':memory:' })
  })

  it('without DB_CONNECTION, the DATABASE_URL scheme picks the engine (a URL is never silently ignored)', () => {
    assert.equal(databaseFromEnv({ DATABASE_URL: 'postgres://u:p@pg/app' }).dialect, postgresDialect)
    assert.equal(databaseFromEnv({ DATABASE_URL: 'postgresql://u:p@pg/app' }).dialect, postgresDialect)
    assert.equal(databaseFromEnv({ DATABASE_URL: 'mysql://u:p@db/app' }).dialect, mysqlDialect)
    assert.throws(() => databaseFromEnv({ DATABASE_URL: 'oracle://u:p@db/app' }), { code: 'FCT_E070' })
    // An explicit DB_CONNECTION always wins over the URL scheme.
    assert.equal(databaseFromEnv({ DB_CONNECTION: 'sqlite', DATABASE_URL: 'postgres://u:p@pg/app' }).dialect, sqliteDialect)
  })

  it('an unknown engine or a bad port fails with FCT_E070 and the supported list', () => {
    assert.throws(() => databaseFromEnv({ DB_CONNECTION: 'oracle' }), (error: unknown) => (error as { code?: string }).code === 'FCT_E070' && /sqlite, mysql, postgres/.test((error as Error).message))
    // DB_PORT only matters for server engines (SQLite, the default, has no port).
    assert.throws(() => databaseFromEnv({ DB_CONNECTION: 'mysql', DB_PORT: 'abc' }), { code: 'FCT_E070' })
    // One name only: `mariadb` is not a separate engine, and the error says what to use.
    assert.throws(() => databaseFromEnv({ DB_CONNECTION: 'mariadb' }), (error: unknown) => /use one of: sqlite, mysql, postgres/i.test((error as Error).message))
  })

  it('an app runs unchanged on the engine the environment picks (SQLite here; MySQL, MariaDB and PostgreSQL servers in conformance)', async () => {
    const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: databaseFromEnv({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:' }) } }))
    try {
      await db.rawQuery('create table notes (id integer primary key, body text)')
      await db.from('notes').insert({ id: 1, body: 'hi' })
      assert.equal((await db.from('notes').firstOrFail()).body, 'hi')
    } finally {
      await db.close()
    }
    assert.equal(mysql({ url: 'mysql://x@y/z' }).dialect, mysqlDialect)
  })
})
