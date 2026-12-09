import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, describe, it } from 'node:test'
import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import { createTestApp } from '@factoria-js/testing'
import { createDatabaseManager, database, dbErrorDetails, defineDatabaseConfig, mysql, pageClientSql, postgres, runMigrations, sqlite } from '../src/index.ts'
import { compileMysqlSessionStatements } from '../src/drivers/mysql.ts'
import { compilePostgresSessionStatements } from '../src/drivers/postgres.ts'
import { dockerAvailable, startEngine } from '../src/conformance/engines.ts'
import type { RunningEngine } from '../src/conformance/engines.ts'

const INDEX = resolve(import.meta.dirname, '../src/index.ts')

describe('session settings: statement compilation and validation (no server)', () => {
  it('compiles Postgres session settings as validated SET statements with literal values', () => {
    assert.deepEqual(compilePostgresSessionStatements(undefined), [])
    assert.deepEqual(
      compilePostgresSessionStatements({
        statement_timeout: '5s',
        work_mem: 4096,
        enable_seqscan: false,
        'app.tenant_id': "acme'1",
      }),
      [
        'SET "statement_timeout" = \'5s\'',
        'SET "work_mem" = 4096',
        'SET "enable_seqscan" = false',
        'SET "app"."tenant_id" = \'acme\'\'1\'',
      ],
    )
  })

  it('compiles MySQL session settings as SET SESSION statements with bound values', () => {
    assert.deepEqual(compileMysqlSessionStatements(undefined), [])
    assert.deepEqual(
      compileMysqlSessionStatements({
        wait_timeout: 120,
        sql_mode: 'STRICT_TRANS_TABLES',
        sql_safe_updates: true,
      }),
      [
        { sql: 'SET SESSION `wait_timeout` = ?', bindings: [120] },
        { sql: 'SET SESSION `sql_mode` = ?', bindings: ['STRICT_TRANS_TABLES'] },
        { sql: 'SET SESSION `sql_safe_updates` = ?', bindings: [true] },
      ],
    )
  })

  it('refuses invalid session setting names and bad values with FCT_E075', async () => {
    for (const bad of ['', 'bad; drop table x', '*', 'a.b.c', '123abc']) {
      assert.throws(() => compilePostgresSessionStatements({ [bad]: '1' }), (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E075', bad)
      assert.throws(() => compileMysqlSessionStatements({ [bad]: '1' }), (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E075', bad)
    }
    assert.throws(() => compileMysqlSessionStatements({ 'app.var': '1' }), (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E075')
    assert.throws(() => compilePostgresSessionStatements({ timeout: Number.NaN }), (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E075')
    assert.throws(() => compileMysqlSessionStatements({ wait_timeout: Number.POSITIVE_INFINITY }), (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E075')

    const pg = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: postgres({ host: '127.0.0.1', port: 1, session: { 'bad name': '1' } }) } }))
    await assert.rejects(pg.rawQuery('select 1'), (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E075')
    await pg.close()

    const my = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: mysql({ host: '127.0.0.1', port: 1, session: { 'bad name': '1' } }) } }))
    await assert.rejects(my.rawQuery('select 1'), (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E075')
    await my.close()
  })
})

describe('dbErrorDetails', () => {
  it('extracts SQLite driver details across FactoriaError cause without SQL or bindings', async () => {
    const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    try {
      await db.rawQuery('create table uniq_items (id integer primary key)')
      await db.rawQuery('insert into uniq_items (id) values (?)', [1])
      let caught: unknown
      try {
        await db.rawQuery('insert into uniq_items (id) values (?)', [1])
      } catch (error) {
        caught = error
      }
      const details = dbErrorDetails(caught)
      assert.equal(details.code, 'ERR_SQLITE_ERROR')
      assert.equal(typeof details.errno, 'number')
      assert.match(details.message, /UNIQUE constraint failed/)
      assert.equal('sql' in details, false)
      assert.equal('bindings' in details, false)
    } finally {
      await db.close()
    }
  })

  it('walks multi-level cause chains, skips FactoriaError wrappers, and excludes SQL text and bindings', () => {
    const mysqlDriverError = Object.assign(new Error("Duplicate entry 'secret@example.com' for key 'users.email'"), {
      code: 'ER_DUP_ENTRY',
      errno: 1062,
      sqlState: '23000',
      sql: "INSERT INTO users (email) VALUES ('secret@example.com')",
      sqlMessage: "Duplicate entry 'secret@example.com' for key 'users.email'",
    })
    const wrapped = new Error('request failed', {
      cause: new FactoriaError('FCT_E071', 'redacted message', { cause: mysqlDriverError }),
    })
    assert.deepEqual(dbErrorDetails(wrapped), {
      code: 'ER_DUP_ENTRY',
      errno: 1062,
      sqlState: '23000',
      message: "Duplicate entry 'secret@example.com' for key 'users.email'",
    })

    const pgDriverError = Object.assign(new Error('duplicate key value violates unique constraint "users_pkey"'), {
      code: '23505',
      detail: 'Key (id)=(secret-id) already exists.',
    })
    assert.deepEqual(dbErrorDetails(new FactoriaError('FCT_E071', 'wrapped', { cause: pgDriverError })), {
      code: '23505',
      message: 'duplicate key value violates unique constraint "users_pkey"',
    })
  })

  it('handles circular cause chains and plain errors safely', () => {
    const circular: Error & { cause?: unknown } = new Error('boom')
    circular.cause = circular
    assert.deepEqual(dbErrorDetails(circular), { message: 'boom' })
  })
})

describe('runMigrations', () => {
  it('runs configured migrations through the migrator in production without process.exit and returns applied count', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fct-run-mig-'))
    const migDir = join(dir, 'custom-migrations')
    const extraDir = join(dir, 'extra-migrations')
    mkdirSync(migDir)
    mkdirSync(extraDir)
    writeFileSync(
      join(migDir, '001_users.ts'),
      `import { defineMigration } from '${INDEX}'
export default defineMigration({
  up({ schema }) { schema.createTable('users', (t) => { t.increments(); t.string('name') }) },
  down({ schema }) { schema.dropTable('users') },
})
`,
    )
    writeFileSync(
      join(migDir, '002_posts.ts'),
      `import { defineMigration } from '${INDEX}'
export default defineMigration({
  up({ schema }) { schema.createTable('posts', (t) => { t.increments(); t.string('title') }) },
  down({ schema }) { schema.dropTable('posts') },
})
`,
    )
    writeFileSync(
      join(extraDir, '003_tags.ts'),
      `import { defineMigration } from '${INDEX}'
export default defineMigration({
  up({ schema }) { schema.createTable('tags', (t) => { t.increments(); t.string('label') }) },
  down({ schema }) { schema.dropTable('tags') },
})
`,
    )

    try {
      await using test = await createTestApp({
        environment: 'production',
        plugins: [
          database(
            {
              default: 'main',
              connections: {
                main: sqlite({ file: join(dir, 'main.db') }),
                secondary: sqlite({ file: join(dir, 'secondary.db') }),
              },
            },
            { migrations: migDir },
          ),
        ],
      })

      assert.equal(await runMigrations(test.app, { dryRun: true }), 0)
      assert.equal(await runMigrations(test.app), 2)
      assert.equal(await runMigrations(test.app), 0)

      const db = test.app.container.make('db')
      assert.equal(await db.schema.hasTable('users'), true)
      assert.equal(await db.schema.hasTable('posts'), true)

      assert.equal(await runMigrations(test.app, { connection: 'secondary', migrations: extraDir }), 1)
      assert.equal(await db.connection('secondary').schema.hasTable('tags'), true)
      assert.equal(await runMigrations(test.app, { migrations: join(dir, 'missing-dir') }), 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

const usersMigration = (name: string) => `import { defineMigration } from '${INDEX}'
export default defineMigration({
  up({ schema }) { schema.createTable('${name}', (t) => { t.increments(); t.string('name') }) },
  down({ schema }) { schema.dropTable('${name}') },
})
`

/** A root with `database/migrations` and `dist/database/migrations` as given (file lists, `null` = folder absent). */
function rootWith(source: Record<string, string> | null, compiled: Record<string, string> | null): string {
  const root = mkdtempSync(join(tmpdir(), 'fct-run-mig-root-'))
  const write = (folder: string, files: Record<string, string> | null) => {
    if (files === null) return
    mkdirSync(join(root, folder), { recursive: true })
    for (const [file, content] of Object.entries(files)) writeFileSync(join(root, folder, file), content)
  }
  write('database/migrations', source)
  write('dist/database/migrations', compiled)
  return root
}

/** Boots an app rooted at `root` on the SQLite file `root/app.db`, runs migrations, and resolves to the applied count. */
async function countWith(root: string, options: { migrations?: string } = {}, plugin?: { migrations: string }): Promise<number> {
  await using test = await createTestApp({
    rootDir: root,
    environment: 'production',
    plugins: [database({ default: 'main', connections: { main: sqlite({ file: join(root, 'app.db') }) } }, plugin)],
  })
  return await runMigrations(test.app, options)
}

/** Lists the tables the migrations created in `root/app.db` (without the migrator's bookkeeping table), opened fresh once the app has closed. */
async function tablesOf(root: string): Promise<string[]> {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(root, 'app.db') }) } }))
  try {
    const rows = (await db.rawQuery("select name from sqlite_master where type = 'table' and name not like 'sqlite\\_%' escape '\\'")).rows
    return rows.map((row) => String(row.name)).filter((name) => name !== 'factoria_migrations').toSorted()
  } finally {
    await db.close()
  }
}

describe('runMigrations: compiled migrations fallback', () => {
  it('uses the source folder when it has migration files, even if dist has some', async () => {
    const root = rootWith({ '001_src.ts': usersMigration('src_table') }, { '001_dist.js': usersMigration('dist_table') })
    try {
      assert.equal(await countWith(root), 1)
      assert.deepEqual(await tablesOf(root), ['src_table'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('uses dist when the source folder is missing', async () => {
    const root = rootWith(null, { '001_dist.js': usersMigration('dist_table') })
    try {
      assert.equal(await countWith(root), 1)
      assert.deepEqual(await tablesOf(root), ['dist_table'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('uses dist when the source folder is empty or has no migration files', async () => {
    const root = rootWith({ 'README.md': '# none', 'types.d.ts': 'export {}' }, { '001_dist.js': usersMigration('dist_table') })
    try {
      assert.equal(await countWith(root), 1)
      assert.deepEqual(await tablesOf(root), ['dist_table'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('never redirects an explicit migrations option or a configured plugin folder to dist', async () => {
    const root = rootWith(null, { '001_dist.js': usersMigration('dist_table') })
    const explicit = join(root, 'explicit')
    mkdirSync(explicit)
    writeFileSync(join(explicit, '001_explicit.ts'), usersMigration('explicit_table'))
    try {
      // The explicit folder runs its own migration. A missing explicit folder is not redirected to dist: nothing runs.
      assert.equal(await countWith(root, { migrations: 'explicit' }), 1)
      assert.deepEqual(await tablesOf(root), ['explicit_table'])
      assert.equal(await countWith(root, { migrations: 'missing-folder' }), 0)
      assert.deepEqual(await tablesOf(root), ['explicit_table'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

if (!(await dockerAvailable())) {
  describe('batch 3 real engine tests (MariaDB, MySQL, Postgres)', () => {
    if (process.env.FCT_REQUIRE_DOCKER === '1') {
      it('needs docker (FCT_REQUIRE_DOCKER=1)', () => {
        throw new Error('FCT_REQUIRE_DOCKER=1 but the docker daemon is not reachable')
      })
    } else {
      it.skip('skipped: the docker daemon is not reachable')
    }
  })
} else {
  describe('batch 3 real engine tests (MariaDB, MySQL, Postgres)', () => {
    let mariadb: RunningEngine | undefined
    let mysqlEng: RunningEngine | undefined
    let postgresEng: RunningEngine | undefined

    after(async () => {
      await Promise.all([mariadb?.stop(), mysqlEng?.stop(), postgresEng?.stop()])
    }, { timeout: 60_000 })

    it('MariaDB 11.4: pageClientSql preserves client ORDER BY across small pages and supports columnSearch', { timeout: 180_000 }, async () => {
      mariadb = await startEngine('mariadb-server')
      const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: mysql({ url: mariadb.url }) } }))
      try {
        await db.rawQuery('create table items (id int primary key, sort_key int not null, label varchar(40) not null)')
        const tuples = Array.from({ length: 20 }, (_, i) => `(${i + 1}, ${20 - i}, 'Item_${i + 1}')`)
        await db.rawQuery(`insert into items (id, sort_key, label) values ${tuples.join(',')}`)

        const sql = 'select id, sort_key, label from items order by sort_key asc'
        const got: number[] = []
        for (let offset = 0; offset < 20; offset += 5) {
          const page = await pageClientSql(db, sql, { offset, limit: 5 })
          assert.equal(page.total, 20)
          assert.equal(page.filtered, 20)
          got.push(...page.rows.map((row) => Number(row.sort_key)))
        }
        assert.deepEqual(
          got,
          Array.from({ length: 20 }, (_, i) => i + 1),
        )

        const searched = await pageClientSql(db, sql, {
          columnSearch: { label: 'item_1', sort_key: '10' },
          offset: 0,
          limit: 10,
        })
        assert.equal(searched.filtered, 1)
        assert.equal(Number(searched.rows[0]?.id), 11)
      } finally {
        await db.close()
      }
    })

    it('MySQL 8.4: applies session settings on every new pooled connection and supports columnSearch', { timeout: 180_000 }, async () => {
      mysqlEng = await startEngine('mysql')
      const db = createDatabaseManager(
        defineDatabaseConfig({
          default: 'main',
          connections: {
            main: mysql({
              url: mysqlEng.url,
              pool: { max: 2 },
              session: { wait_timeout: 321, sql_mode: 'STRICT_ALL_TABLES' },
            }),
          },
        }),
      )
      try {
        const res = await db.rawQuery<{ wt: number; sm: string }>('select @@session.wait_timeout as wt, @@session.sql_mode as sm')
        assert.equal(Number(res.rows[0]?.wt), 321)
        assert.equal(res.rows[0]?.sm, 'STRICT_ALL_TABLES')

        // A transaction checks out a pooled connection too; verify the setting holds there.
        const inTrx = await db.transaction(async (trx) => trx.rawQuery<{ wt: number }>('select @@session.wait_timeout as wt'))
        assert.equal(Number(inTrx.rows[0]?.wt), 321)

        await db.rawQuery('create table people (id int primary key, name varchar(40))')
        await db.rawQuery("insert into people values (1, 'Alice'), (2, 'Bob')")
        const page = await pageClientSql(db, 'select id, name from people', { columnSearch: { name: 'ALI', id: '1' }, offset: 0, limit: 10 })
        assert.equal(page.filtered, 1)
        assert.equal(page.rows[0]?.name, 'Alice')
      } finally {
        await db.close()
      }
    })

    it('PostgreSQL 17: applies session settings on every new pooled connection and supports columnSearch', { timeout: 180_000 }, async () => {
      postgresEng = await startEngine('postgres')
      const db = createDatabaseManager(
        defineDatabaseConfig({
          default: 'main',
          connections: {
            main: postgres({
              url: postgresEng.url,
              pool: { max: 2 },
              session: { statement_timeout: '43210ms', application_name: 'fct-session-test', enable_seqscan: false },
            }),
          },
        }),
      )
      try {
        const timeout = await db.rawQuery<{ statement_timeout: string }>('show statement_timeout')
        const appName = await db.rawQuery<{ application_name: string }>('show application_name')
        const seqscan = await db.rawQuery<{ enable_seqscan: string }>('show enable_seqscan')
        assert.equal(timeout.rows[0]?.statement_timeout, '43210ms')
        assert.equal(appName.rows[0]?.application_name, 'fct-session-test')
        assert.equal(seqscan.rows[0]?.enable_seqscan, 'off')

        await db.rawQuery('create table people (id integer primary key, name text)')
        await db.rawQuery("insert into people values (1, 'Alice'), (2, 'Bob')")
        const page = await pageClientSql(db, 'select id, name from people', { columnSearch: { name: 'ALI', id: '1' }, offset: 0, limit: 10 })
        assert.equal(page.filtered, 1)
        assert.equal(page.rows[0]?.name, 'Alice')
      } finally {
        await db.close()
      }
    })
  })
}
