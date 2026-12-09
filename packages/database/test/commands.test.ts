import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createKernel } from '@factoria-js/console'
import { createTestApp } from '@factoria-js/testing'
import { database, sqlite } from '../src/index.ts'
import type { DatabaseManager } from '../src/index.ts'

const INDEX = resolve(import.meta.dirname, '../src/index.ts')

const MIGRATIONS: Record<string, string> = {
  '001_create_users.ts': `import { defineMigration } from '${INDEX}'
export default defineMigration({
  up({ schema }) { schema.createTable('users', (table) => { table.increments(); table.string('name') }) },
  down({ schema }) { schema.dropTable('users') },
})
`,
  '002_create_posts.ts': `import { defineMigration } from '${INDEX}'
export default defineMigration({
  up({ schema }) { schema.createTable('posts', (table) => { table.increments(); table.string('title') }) },
  down({ schema }) { schema.dropTable('posts') },
})
`,
}

const seeder = (name: string): string => `import { defineSeeder } from '${INDEX}'
export default defineSeeder({
  async run(db) { await db.rawQuery("insert into users (name) values ('${name}')") },
})
`

const SEEDERS: Record<string, string> = {
  '01_first.ts': seeder('first'),
  '02_second.ts': seeder('second'),
}

describe('database commands (SQLite, real console kernel)', () => {
  let dir: string

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'fct-dbcmd-'))
    mkdirSync(join(dir, 'migrations'))
    mkdirSync(join(dir, 'seeders'))
    for (const [file, source] of Object.entries(MIGRATIONS)) writeFileSync(join(dir, 'migrations', file), source)
    for (const [file, source] of Object.entries(SEEDERS)) writeFileSync(join(dir, 'seeders', file), source)
  })

  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const plugin = () =>
    database(
      { default: 'main', connections: { main: sqlite({ file: join(dir, 'app.db') }) } },
      { migrations: join(dir, 'migrations'), seeders: join(dir, 'seeders') },
    )

  /** Runs `fct <argv>` through the real kernel against the temp project. */
  async function fct(argv: string[], options: { env?: Record<string, string>; answer?: boolean } = {}) {
    let out = ''
    let err = ''
    const questions: string[] = []
    const kernel = createKernel({
      cwd: dir,
      env: options.env ?? {},
      stdout: { write: (chunk) => (out += chunk) },
      stderr: { write: (chunk) => (err += chunk) },
      loadConfig: () => Promise.resolve({ plugins: [plugin()] }),
      confirm: (question) => {
        questions.push(question)
        return Promise.resolve(options.answer ?? false)
      },
    })
    const code = await kernel.run(argv)
    return { code, out, err, questions }
  }

  /** Inspects the database file through a second app, closed afterwards. */
  async function inspect<T>(work: (db: () => DatabaseManager) => Promise<T>): Promise<T> {
    await using test = await createTestApp({ plugins: [plugin()] })
    return work(() => test.app.container.make('db'))
  }

  const tables = (): Promise<string[]> =>
    inspect(async (db) => {
      const rows = (await db().rawQuery("select name from sqlite_master where type = 'table' and name not like 'sqlite\\_%' escape '\\' order by name")).rows
      return rows.map((row) => String(row.name))
    })

  const reset = async (): Promise<void> => {
    rmSync(join(dir, 'app.db'), { force: true })
  }

  it('migrate → status → rollback → status; migrate again gives the same columns', async () => {
    await reset()
    const first = await fct(['migrate'])
    assert.equal(first.code, 0, first.err)
    assert.match(first.out, /001_create_users/)
    assert.match(first.out, /002_create_posts/)
    const columns = await inspect(async (db) => db().schema.columns('users'))
    assert.deepEqual(
      columns.map((column) => column.name),
      ['id', 'name'],
    )

    const status = await fct(['migrate:status', '--json'])
    assert.equal(status.code, 0, status.err)
    const rows = JSON.parse(status.out) as { name: string; batch: number | null; ranAt: string | null }[]
    assert.deepEqual(
      rows.map((row) => [row.name, row.batch]),
      [['001_create_users', 1], ['002_create_posts', 1]],
    )
    assert.ok(rows.every((row) => row.ranAt !== null))

    const rolled = await fct(['migrate:rollback'])
    assert.equal(rolled.code, 0, rolled.err)
    assert.deepEqual(await tables(), ['factoria_migrations'])
    const pending = JSON.parse((await fct(['migrate:status', '--json'])).out) as { batch: number | null }[]
    assert.deepEqual(pending.map((row) => row.batch), [null, null])

    const again = await fct(['migrate'])
    assert.equal(again.code, 0, again.err)
    assert.deepEqual(await inspect(async (db) => db().schema.columns('users')), columns)

    const nothing = await fct(['migrate'])
    assert.equal(nothing.code, 0)
    assert.match(nothing.out, /Nothing to migrate/)
  })

  it('--steps rolls back more than one batch', async () => {
    await reset()
    assert.equal((await fct(['migrate'])).code, 0)
    const dropped = await fct(['migrate:rollback', '--steps', '2'])
    assert.equal(dropped.code, 0, dropped.err)
    assert.deepEqual(await tables(), ['factoria_migrations'])
    const invalid = await fct(['migrate:rollback', '--steps', '0'])
    assert.equal(invalid.code, 1)
  })

  it('--dry-run prints the SQL per migration and changes nothing', async () => {
    await reset()
    const dry = await fct(['migrate', '--dry-run'])
    assert.equal(dry.code, 0, dry.err)
    assert.match(dry.out, /-- 001_create_users/)
    assert.match(dry.out, /create table "users"/i)
    assert.deepEqual(await tables(), [])

    assert.equal((await fct(['migrate'])).code, 0)
    const dryRollback = await fct(['migrate:rollback', '--dry-run'])
    assert.equal(dryRollback.code, 0, dryRollback.err)
    assert.match(dryRollback.out, /drop table "posts"/i)
    assert.deepEqual(await tables(), ['factoria_migrations', 'posts', 'users'])
  })

  it('--json prints one result document', async () => {
    await reset()
    const result = await fct(['migrate', '--json'])
    assert.equal(result.code, 0, result.err)
    const document = JSON.parse(result.out) as { ran: string[]; sql: { migration: string; statements: string[] }[] }
    assert.deepEqual(document.ran, ['001_create_users', '002_create_posts'])
    assert.equal(document.sql.length, 2)
  })

  it('production needs --force for migrate, rollback, db:seed and db:wipe', async () => {
    await reset()
    const env = { APP_ENV: 'production' }
    for (const argv of [['migrate'], ['migrate:rollback'], ['db:seed'], ['db:wipe']]) {
      const refused = await fct(argv, { env, answer: true })
      assert.equal(refused.code, 1, argv.join(' '))
      assert.match(refused.err, /--force/)
      assert.deepEqual(refused.questions, [])
    }
    assert.deepEqual(await tables(), [])

    const forced = await fct(['migrate', '--force'], { env })
    assert.equal(forced.code, 0, forced.err)
    assert.deepEqual(await tables(), ['factoria_migrations', 'posts', 'users'])
    const wiped = await fct(['db:wipe', '--force'], { env })
    assert.equal(wiped.code, 0, wiped.err)
    assert.deepEqual(await tables(), [])
  })

  it('db:seed runs every seeder in name order, or only --class', async () => {
    await reset()
    assert.equal((await fct(['migrate'])).code, 0)
    const all = await fct(['db:seed'])
    assert.equal(all.code, 0, all.err)
    const names = await inspect(async (db) => (await db().rawQuery('select name from users order by id')).rows.map((row) => String(row.name)))
    assert.deepEqual(names, ['first', 'second'])

    const one = await fct(['db:seed', '--class', '02_second', '--json'])
    assert.equal(one.code, 0, one.err)
    assert.deepEqual((JSON.parse(one.out) as { ran: string[] }).ran, ['02_second'])
    const count = await inspect(async (db) => Number((await db().rawQuery('select count(*) as total from users')).rows[0]?.total))
    assert.equal(count, 3)

    const missing = await fct(['db:seed', '--class', 'nope'])
    assert.equal(missing.code, 1)
    assert.match(missing.err, /nope/)
  })

  it('db:wipe declined leaves the tables; accepted drops all, including the migrations table', async () => {
    await reset()
    assert.equal((await fct(['migrate'])).code, 0)

    const declined = await fct(['db:wipe'], { answer: false })
    assert.equal(declined.code, 1)
    assert.deepEqual(declined.questions, ['Drop every table on "main"?'])
    assert.deepEqual(await tables(), ['factoria_migrations', 'posts', 'users'])

    const accepted = await fct(['db:wipe'], { answer: true })
    assert.equal(accepted.code, 0, accepted.err)
    assert.deepEqual(accepted.questions, ['Drop every table on "main"?'])
    assert.deepEqual(await tables(), [])
  })

  it('an unknown --connection exits 1 with the error message', async () => {
    await reset()
    const result = await fct(['migrate', '--connection', 'ghost'])
    assert.equal(result.code, 1)
    assert.match(result.err, /ghost/)
  })
})
