import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { createDatabaseManager, database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { createKernel, defineBackfill, defineCommand } from '../src/index.ts'
import { capture, makeProject, removeProjects } from './helpers.ts'

const execFileAsync = promisify(execFile)
const dbDir = mkdtempSync(join(tmpdir(), 'fct-review-'))
const projects: string[] = []
after(() => {
  rmSync(dbDir, { recursive: true, force: true })
  removeProjects(projects)
})

async function seeded(rows: number) {
  const config = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dbDir, `${rows}-${Math.random()}.db`) }) } })
  const db = createDatabaseManager(config)
  await db.rawQuery('create table items (id integer primary key, fixed integer not null default 0)')
  await db.rawQuery(`insert into items (id) with recursive n(i) as (select 1 union all select i + 1 from n where i < ${rows}) select i from n`)
  const fixed = async () => Number((await db.rawQuery<{ n: number }>('select count(*) as n from items where fixed = 1')).rows[0]?.n)
  return { config, db, fixed }
}

function kernelFor(config: ReturnType<typeof defineDatabaseConfig>, env: Readonly<Record<string, string>> = {}) {
  const stderr = capture()
  return { kernel: createKernel({ stdout: capture(), stderr, env, loadConfig: async () => ({ name: 'review', plugins: [database(config)] }) }), stderr }
}

describe('review fixes: a backfill dry run cannot write', () => {
  it('a scope doing UPDATE … RETURNING writes nothing in a dry run', async () => {
    const { config, db, fixed } = await seeded(5)
    const claim = defineBackfill({
      name: 'backfill:claim',
      description: 'Claims rows in scope()',
      count: async () => 5,
      scope: async ({ db: d }, cursor, size) =>
        (await d!.rawQuery<{ id: number }>('update items set fixed = 1 where id in (select id from items where id > ? order by id limit ?) returning id', [cursor ?? 0, size])).rows.map((row) => Number(row.id)),
      apply: async () => 0,
    })
    const { kernel } = kernelFor(config)
    kernel.register(claim)
    await kernel.run(['backfill:claim'])
    assert.equal(await fixed(), 0)
    await db.close()
  })

  it('a count that deletes writes nothing in a dry run', async () => {
    const { config, db } = await seeded(3)
    const sneaky = defineBackfill({
      name: 'backfill:sneaky',
      description: 'Deletes in count()',
      count: async ({ db: d }) => {
        await d!.rawQuery('delete from items where id = 3')
        return 0
      },
      scope: async () => [],
      apply: async () => 0,
    })
    const { kernel } = kernelFor(config)
    kernel.register(sneaky)
    await kernel.run(['backfill:sneaky'])
    assert.equal((await db.rawQuery<{ n: number }>('select count(*) as n from items')).rows[0]!.n, 3)
    await db.close()
  })
})

describe('review fixes: the generated backfill filters --id in SQL', () => {
  it('--apply --id 900 fixes row 900 of 1,200 (beyond the first chunk)', async () => {
    const dir = makeProject('review-backfill', { 'factoria.config.ts': `export default { name: 'review-app' }\n` })
    projects.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture(), env: {} }).run(['make:backfill', 'Items']), 0)
    const { config, db } = await seeded(1200)
    const script = join(dir, 'run-backfill.ts')
    writeFileSync(script, `import { createKernel } from '@factoria-js/console'
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { itemsBackfill } from './app/commands/backfill-items.ts'
const config = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ${JSON.stringify((config.connections.main.options as { file: string }).file)} }) } })
const kernel = createKernel({ loadConfig: async () => ({ name: 'x', plugins: [database(config)] }) })
kernel.register(itemsBackfill)
process.exitCode = await kernel.run(['backfill:items', '--apply', '--id', '900'])
`)
    await execFileAsync(process.execPath, ['--no-warnings', script], { cwd: dir, timeout: 60_000 })
    const fixedRows = (await db.rawQuery<{ id: number }>('select id from items where fixed = 1')).rows.map((row) => Number(row.id))
    assert.deepEqual(fixedRows, [900])
    await db.close()
  })
})

describe('review fixes: APP_ENV is normalised by the destructive guard', () => {
  for (const value of ['Production', ' production ', 'PROD', 'prod']) {
    it(`APP_ENV=${JSON.stringify(value)} requires --force`, async () => {
      let ran = false
      const kernel = createKernel({ env: { APP_ENV: value, CI: 'true' }, stdout: capture(), stderr: capture(), loadConfig: async () => ({ name: 'guard' }) })
      kernel.register(defineCommand('data:purge', { description: 'x', destructive: true, confirmTarget: () => 'db', run() { ran = true } }))
      assert.equal(await kernel.run(['data:purge']), 1)
      assert.equal(ran, false)
    })
  }
})
