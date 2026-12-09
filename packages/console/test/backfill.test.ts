import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { createDatabaseManager, database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { createKernel, defineBackfill } from '../src/index.ts'
import { capture, cleanEnv, makeProject, removeProjects, repoRoot } from './helpers.ts'

const execFileAsync = promisify(execFile)
const tsc = resolve(repoRoot, 'node_modules/typescript/bin/tsc')
const dirs: string[] = []
const dbDir = mkdtempSync(join(tmpdir(), 'fct-backfill-'))
after(() => {
  removeProjects(dirs)
  rmSync(dbDir, { recursive: true, force: true })
})

/** A file database (each kernel run boots the app again) with `rows` unfixed items. */
async function seeded(rows: number) {
  const config = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dbDir, `${rows}-${Math.random()}.db`) }) } })
  const db = createDatabaseManager(config)
  await db.rawQuery('create table items (id integer primary key, fixed integer not null default 0)')
  await db.rawQuery(`insert into items (id) with recursive n(i) as (select 1 union all select i + 1 from n where i < ${rows}) select i from n`)
  return { config, db, fixed: async () => Number((await db.rawQuery<{ n: number }>('select count(*) as n from items where fixed = 1')).rows[0]?.n) }
}

/** The repair under test: `failAt` makes the chunk containing that id throw (after its update ran, so the transaction must roll it back). */
function itemsBackfill(options: { readonly failAt?: number; readonly calls?: number[][] } = {}) {
  return defineBackfill({
    name: 'backfill:items',
    description: 'Mark items fixed',
    chunkSize: 4,
    flags: { only: { type: 'string', description: 'A custom flag' } },
    async count({ db, scope }) {
      const { rows } = await db!.rawQuery<{ n: number }>('select count(*) as n from items where fixed = 0 and id > ?', [scope.after ?? 0])
      return Number(rows[0]?.n)
    },
    async scope({ db }, cursor, size) {
      const { rows } = await db!.rawQuery<{ id: number }>('select id from items where fixed = 0 and id > ? order by id limit ?', [cursor ?? 0, size])
      return rows.map((row) => Number(row.id))
    },
    async apply({ db, writing }, ids) {
      assert.equal(writing, true)
      options.calls?.push([...ids].map(Number))
      const { rowCount } = await db!.rawQuery(`update items set fixed = 1 where id in (${ids.map(() => '?').join(', ')})`, ids)
      if (options.failAt !== undefined && ids.map(Number).includes(options.failAt)) throw new Error(`item ${options.failAt} is broken`)
      return rowCount
    },
  })
}

async function run(config: ReturnType<typeof defineDatabaseConfig>, command: ReturnType<typeof defineBackfill>, ...argv: string[]) {
  const stdout = capture()
  const stderr = capture()
  const kernel = createKernel({ stdout, stderr, env: {}, loadConfig: async () => ({ name: 'backfill-test', plugins: [database(config)] }) })
  kernel.register(command)
  const code = await kernel.run(argv)
  return { code, stdout: stdout.output, stderr: stderr.output }
}

describe('defineBackfill', () => {
  it('is a dry run by default: prints the count, walks the chunks, writes nothing', async () => {
    const { config, db, fixed } = await seeded(10)
    const calls: number[][] = []
    const result = await run(config, itemsBackfill({ calls }), 'backfill:items')
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /backfill:items: 10 row\(s\) in scope/)
    assert.match(result.stdout, /Dry run: nothing is written/)
    assert.match(result.stdout, /chunk 3: 2 row\(s\), 10\/10, cursor 10/)
    assert.deepEqual(calls, [], 'apply never ran')
    assert.equal(await fixed(), 0)
    await db.close()
  })

  it('--apply writes chunk by chunk, each in a transaction', async () => {
    const { config, db, fixed } = await seeded(10)
    const calls: number[][] = []
    const result = await run(config, itemsBackfill({ calls }), 'backfill:items', '--apply', '--json')
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, dryRun: false, total: 10, processed: 10, changed: 10, chunks: 3, cursor: 10 })
    assert.deepEqual(calls, [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10]])
    assert.equal(await fixed(), 10)
    await db.close()
  })

  it('--after resumes after a cursor; --limit and --chunk-size bound the run', async () => {
    const { config, db, fixed } = await seeded(10)
    const resumed = await run(config, itemsBackfill(), 'backfill:items', '--apply', '--after', '6', '--json')
    assert.equal(JSON.parse(resumed.stdout).processed, 4)
    assert.equal(await fixed(), 4)
    const { config: second, db: db2, fixed: fixed2 } = await seeded(10)
    const limited = await run(second, itemsBackfill(), 'backfill:items', '--apply', '--limit', '3', '--chunk-size', '2', '--json')
    assert.deepEqual({ processed: JSON.parse(limited.stdout).processed, chunks: JSON.parse(limited.stdout).chunks }, { processed: 3, chunks: 2 })
    assert.equal(await fixed2(), 3)
    assert.equal((await run(second, itemsBackfill(), 'backfill:items', '--limit', '0')).code, 1)
    await db.close()
    await db2.close()
  })

  it('a failure exits 1, rolls back the failed chunk, and prints the last completed cursor to resume from', async () => {
    const { config, db, fixed } = await seeded(10)
    const failed = await run(config, itemsBackfill({ failAt: 6 }), 'backfill:items', '--apply')
    assert.equal(failed.code, 1)
    assert.match(failed.stderr, /failed after 4 row\(s\): item 6 is broken/)
    assert.match(failed.stderr, /Last completed cursor: 4\. Resume with --after 4/)
    assert.equal(await fixed(), 4, 'the failed chunk (5-8) was rolled back')
    // Resuming from the printed cursor finishes the job.
    const resumed = await run(config, itemsBackfill(), 'backfill:items', '--apply', '--after', '4', '--json')
    assert.equal(resumed.code, 0)
    assert.equal(await fixed(), 10)
    await db.close()
  })

  it('--keep-going skips a failed chunk, commits the others, and lists the failed range', async () => {
    const { config, db, fixed } = await seeded(10)
    const kept = await run(config, itemsBackfill({ failAt: 6 }), 'backfill:items', '--apply', '--keep-going', '--json')
    assert.equal(kept.code, 1, kept.stderr)
    assert.equal(await fixed(), 6, 'chunks 1 and 3 committed; the failed chunk 5-8 was rolled back')
    const body = JSON.parse(kept.stdout)
    assert.deepEqual(body.failed, [{ first: 5, last: 8, size: 4, error: 'item 6 is broken' }])
    assert.deepEqual({ ok: body.ok, dryRun: body.dryRun, processed: body.processed, changed: body.changed, chunks: body.chunks, cursor: body.cursor }, { ok: false, dryRun: false, processed: 6, changed: 6, chunks: 2, cursor: 10 })
    assert.match(kept.stderr, /backfill:items: chunk 5\.\.8 \(4 row\(s\)\) failed and was skipped: item 6 is broken/)
    assert.match(kept.stderr, /backfill:items: 1 chunk\(s\) failed, 6 row\(s\) committed\. Rerun each failed range with --from\/--to or --id\./)
    await db.close()
  })

  it('without --keep-going a failed chunk still stops the run at that chunk', async () => {
    const { config, db, fixed } = await seeded(10)
    const stopped = await run(config, itemsBackfill({ failAt: 6 }), 'backfill:items', '--apply', '--json')
    assert.equal(stopped.code, 1)
    assert.equal(await fixed(), 4, 'chunk 2 was rolled back and chunk 3 never ran')
    assert.equal(JSON.parse(stopped.stdout).failed, undefined)
    await db.close()
  })

  it('--keep-going with no failing chunk exits 0 and has no failed key', async () => {
    const { config, db, fixed } = await seeded(10)
    const clean = await run(config, itemsBackfill(), 'backfill:items', '--apply', '--keep-going', '--json')
    assert.equal(clean.code, 0, clean.stderr)
    assert.deepEqual(JSON.parse(clean.stdout), { ok: true, dryRun: false, total: 10, processed: 10, changed: 10, chunks: 3, cursor: 10 })
    assert.equal(await fixed(), 10)
    await db.close()
  })

  it('--keep-going does not skip a scope failure: the run stops as before', async () => {
    const { config, db, fixed } = await seeded(10)
    let scopeCalls = 0
    const broken = defineBackfill({
      name: 'backfill:items',
      description: 'Mark items fixed',
      chunkSize: 4,
      async count() {
        return 10
      },
      async scope(context, cursor, size) {
        scopeCalls++
        if (scopeCalls === 2) throw new Error('scope broke')
        const { rows } = await context.db!.rawQuery<{ id: number }>('select id from items where fixed = 0 and id > ? order by id limit ?', [cursor ?? 0, size])
        return rows.map((row) => Number(row.id))
      },
      async apply(context, ids) {
        const { rowCount } = await context.db!.rawQuery(`update items set fixed = 1 where id in (${ids.map(() => '?').join(', ')})`, ids)
        return rowCount
      },
    })
    const result = await run(config, broken, 'backfill:items', '--apply', '--keep-going', '--json')
    assert.equal(result.code, 1)
    assert.match(result.stderr, /failed after 4 row\(s\): scope broke/)
    assert.equal(JSON.parse(result.stdout).failed, undefined)
    assert.equal(await fixed(), 4)
    await db.close()
  })

  it('apply may return { changed } and that count is added', async () => {
    const { config, db } = await seeded(10)
    const object = defineBackfill({
      name: 'backfill:items',
      description: 'Mark items fixed',
      chunkSize: 4,
      async count() {
        return 10
      },
      async scope(context, cursor, size) {
        const { rows } = await context.db!.rawQuery<{ id: number }>('select id from items where fixed = 0 and id > ? order by id limit ?', [cursor ?? 0, size])
        return rows.map((row) => Number(row.id))
      },
      async apply(context, ids) {
        await context.db!.rawQuery(`update items set fixed = 1 where id in (${ids.map(() => '?').join(', ')})`, ids)
        return { changed: 5 }
      },
    })
    const result = await run(config, object, 'backfill:items', '--apply', '--json')
    assert.equal(result.code, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).changed, 15)
    await db.close()
  })

  it('refuses custom flags that clash with the standard ones', () => {
    assert.throws(() => defineBackfill({ name: 'backfill:x', description: 'x', flags: { apply: { type: 'boolean', description: 'x' } }, count: async () => 0, scope: async () => [], apply: async () => 0 }), { code: 'FCT_E061' })
  })
})

describe('make:backfill', () => {
  it('generates a backfill command and test that type-check and pass', async () => {
    const dir = makeProject('make-backfill', {
      'factoria.config.ts': `export default { name: 'backfill-app' }\n`,
      'tsconfig.json': JSON.stringify({ extends: '../../../../../tsconfig.base.json', compilerOptions: { noEmit: true }, include: ['**/*.ts'] }),
    })
    dirs.push(dir)
    const stderr = capture()
    const kernel = createKernel({ cwd: dir, stdout: capture(), stderr, env: {} })
    assert.equal(await kernel.run(['make:backfill', 'OrderTotals']), 0, stderr.output)
    assert.ok(existsSync(resolve(dir, 'app/commands/backfill-order-totals.ts')))
    assert.ok(existsSync(resolve(dir, 'tests/backfill-order-totals.test.ts')))
    try {
      await execFileAsync(process.execPath, [tsc, '-p', resolve(dir, 'tsconfig.json')], { cwd: dir, timeout: 120_000 })
    } catch (error) {
      assert.fail(`generated files do not type-check:\n${(error as { stdout?: string }).stdout ?? String(error)}`)
    }
    const result = await execFileAsync(process.execPath, ['--no-warnings', '--test', resolve(dir, 'tests/backfill-order-totals.test.ts')], { cwd: dir, env: cleanEnv(), timeout: 120_000 })
    assert.match(result.stdout, /ℹ pass 2/)
    assert.match(result.stdout, /ℹ fail 0/)
    // Invalid names write nothing.
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture(), env: {} }).run(['make:backfill', '../x']), 1)
  })
})
