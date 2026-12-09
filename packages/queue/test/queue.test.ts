import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createDatabaseManager, createMigrator, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { createRequestContext, currentActor, currentContext, defineProvider, inject, isFactoriaError, memo, runWithContext, setActor } from '@factoria-js/core'
import { createTestApp } from '@factoria-js/testing'
import { createQueue, createQueueTables, databaseQueueDriver, defineJob, fake, queue as queuePlugin, queueMigration } from '../src/index.ts'
import type { Queue } from '../src/index.ts'
import { forEachEngine } from './engines.ts'

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const dir = mkdtempSync(join(tmpdir(), 'fct-queue-'))
const managers: DatabaseManager[] = []
const openFile = (file: string): DatabaseManager => {
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } }))
  managers.push(manager)
  return manager
}
after(async () => {
  for (const manager of managers) await manager.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('defineJob', () => {
  it('applies defaults and validates input', () => {
    const job = defineJob({ name: 'a', handler: () => {} })
    assert.equal(job.retries, 3)
    assert.equal(job.queue, 'default')
    assert.throws(() => defineJob({ name: '', handler: () => {} }), RangeError)
    assert.throws(() => defineJob({ name: 'b', handler: () => {}, retries: -1 }), RangeError)
    assert.throws(() => defineJob({ name: 'c', handler: () => {}, backoff: [-5] }), RangeError)
  })
})

describe('sync driver', () => {
  it('runs inline, retrying up to the limit, and fails with FCT_E100', async () => {
    let attempts = 0
    const queue = createQueue({ driver: 'sync' })
    const flaky = defineJob<number>({
      name: 'flaky',
      retries: 2,
      handler: (_payload, ctx) => {
        attempts = ctx.attempt
        if (ctx.attempt < 3) throw new Error('nope')
      },
    })
    await queue.dispatch(flaky, 1)
    assert.equal(attempts, 3)

    const broken = defineJob({ name: 'broken', retries: 1, handler: () => { throw new Error('always') } })
    await assert.rejects(queue.dispatch(broken, undefined), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E100')
    assert.deepEqual(await queue.stats(), { waiting: 0, delayed: 0, running: 0, failed: 0 })
    assert.equal(await queue.cancel(1), false)
  })
})

describe('actor in jobs (sync driver)', () => {
  it('runs the handler as the dispatcher, in its own context', async () => {
    const queue = createQueue({ driver: 'sync' })
    const seen: unknown[] = []
    let outerRequestId: string | undefined
    let innerRequestId: string | undefined
    const job = defineJob<number>({
      name: 'sync.actor',
      handler: async (payload, ctx) => {
        innerRequestId = currentContext()?.requestId
        seen.push({ payload, current: currentActor(), ctx: ctx.actor, memoed: await memo('m', () => payload) })
      },
    })
    await runWithContext(createRequestContext(), async () => {
      outerRequestId = currentContext()?.requestId
      setActor({ id: 42, type: 'user', name: 'Ana' })
      await queue.dispatch(job, 1)
    })
    await queue.dispatch(job, 2)
    assert.deepEqual(seen, [
      { payload: 1, current: { id: 42, type: 'user', name: 'Ana' }, ctx: { id: 42, type: 'user', name: 'Ana' }, memoed: 1 },
      { payload: 2, current: undefined, ctx: undefined, memoed: 2 },
    ])
    assert.notEqual(innerRequestId, undefined)
    assert.notEqual(innerRequestId, outerRequestId, 'the job has a fresh context, not the request one')
  })
})

describe('sync driver context (regression: request locals reach sync jobs)', () => {
  // Stands in for @factoria-js/tenancy's tenant key (tenancy is not a queue dependency).
  const TENANT = Symbol.for('factoria.tenancy.tenant')

  it('a sync job sees the dispatcher\'s request locals, but not its memo cache', async () => {
    const queue = createQueue({ driver: 'sync' })
    const seen: unknown[] = []
    let computed = 0
    const job = defineJob<number>({
      name: 'sync.locals',
      handler: async (payload) => {
        const locals = currentContext()?.locals
        seen.push({
          payload,
          tenant: locals?.get(TENANT),
          plain: locals?.get('feature'),
          actor: currentActor()?.id,
          memoed: await memo('expensive', () => ++computed),
        })
        locals?.set('written-by-job', true)
      },
    })
    const request = createRequestContext()
    await runWithContext(request, async () => {
      request.locals.set(TENANT, { id: 'acme' })
      request.locals.set('feature', 'on')
      setActor({ id: 7 })
      await memo('expensive', () => ++computed) // the request's own memo entry: computed = 1
      await queue.dispatch(job, 1)
    })
    assert.deepEqual(seen, [{ payload: 1, tenant: { id: 'acme' }, plain: 'on', actor: 7, memoed: 2 }], 'the job recomputes: memo is not shared')
    assert.equal(request.locals.has('written-by-job'), false, 'the job writes to its own copy of the locals')
  })

  it('each sync retry starts from the dispatcher\'s locals again', async () => {
    const queue = createQueue({ driver: 'sync' })
    const tenants: unknown[] = []
    const job = defineJob({
      name: 'sync.retry.locals',
      retries: 1,
      handler: (_payload, ctx) => {
        tenants.push(currentContext()?.locals.get(TENANT))
        currentContext()?.locals.set(TENANT, 'mutated')
        if (ctx.attempt === 1) throw new Error('first attempt fails')
      },
    })
    await runWithContext(createRequestContext(), async () => {
      currentContext()?.locals.set(TENANT, 'acme')
      await queue.dispatch(job, undefined)
    })
    assert.deepEqual(tenants, ['acme', 'acme'])
  })
})

describe('fake queue', () => {
  it('records dispatches and asserts', async () => {
    const queue = fake()
    const job = defineJob<{ id: number }>({ name: 'sendInvoice', handler: () => {} })
    queue.assertNothingDispatched()
    await queue.dispatch(job, { id: 7 })
    queue.assertDispatched(job, (payload) => payload.id === 7)
    queue.assertDispatched('sendInvoice')
    assert.throws(() => queue.assertDispatched(job, (payload) => payload.id === 8))
    assert.throws(() => queue.assertNotDispatched(job))
  })
})

describe('queueMigration', () => {
  it('creates the job and failed-job tables on migrate and drops both on rollback', async () => {
    const manager = openFile(join(dir, 'queue-migration.sqlite'))
    const migrator = createMigrator({ database: manager, migrations: { '0001_queue': queueMigration({ table: 'custom_jobs', failedTable: 'custom_failed' }) } })
    await migrator.migrate()
    assert.equal(await manager.schema.hasTable('custom_jobs'), true)
    assert.equal(await manager.schema.hasTable('custom_failed'), true)
    await migrator.rollback()
    assert.equal(await manager.schema.hasTable('custom_jobs'), false)
    assert.equal(await manager.schema.hasTable('custom_failed'), false)
  })
})

describe('inline worker', () => {
  it('runs queued jobs inside the app and stops them on shutdown', async () => {
    const dbFile = join(dir, 'inline-worker.sqlite')
    const manager = openFile(dbFile)
    await createQueueTables(manager)
    const seen: number[] = []
    const job = defineJob<{ n: number }>({ name: 'inline.job', handler: (payload) => { seen.push(payload.n) } })
    const driver = databaseQueueDriver({ database: () => manager, visibilityMs: 60_000 })
    await using test = await createTestApp({ plugins: [queuePlugin({ driver, jobs: [job as never], inlineWorker: { pollMs: 10 } })] })
    await test.app.container.make('queue').dispatch(job, { n: 1 })
    await waitFor(() => seen.length === 1, 'the inline worker to run the job')
    assert.deepEqual(seen, [1])
  })

  it('does nothing when inlineWorker is not set', async () => {
    const dbFile = join(dir, 'no-inline-worker.sqlite')
    const manager = openFile(dbFile)
    await createQueueTables(manager)
    const seen: number[] = []
    const job = defineJob<{ n: number }>({ name: 'idle.job', handler: (payload) => { seen.push(payload.n) } })
    const driver = databaseQueueDriver({ database: () => manager, visibilityMs: 60_000 })
    await using test = await createTestApp({ plugins: [queuePlugin({ driver, jobs: [job as never] })] })
    await test.app.container.make('queue').dispatch(job, { n: 2 })
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(seen, [])
    assert.equal(await test.app.container.make('queue').size(), 1)
  })

  it('skips starting inlineWorker when app role is worker or task', async () => {
    for (const role of ['worker', 'task'] as const) {
      const dbFile = join(dir, `inline-role-${role}.sqlite`)
      const manager = openFile(dbFile)
      await createQueueTables(manager)
      const seen: number[] = []
      const job = defineJob<{ n: number }>({ name: `role.${role}`, handler: (payload) => { seen.push(payload.n) } })
      const driver = databaseQueueDriver({ database: () => manager, visibilityMs: 60_000 })
      await using test = await createTestApp({ role, plugins: [queuePlugin({ driver, jobs: [job as never], inlineWorker: { pollMs: 10 } })] })
      await test.app.container.make('queue').dispatch(job, { n: 9 })
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.deepEqual(seen, [], `inlineWorker must not run for role ${role}`)
      assert.equal(await test.app.container.make('queue').size(), 1)
    }
  })
})

forEachEngine('database queue', (engine) => {
  const make = (workerId = 'w1', now?: () => number): { queue: Queue; driver: ReturnType<typeof databaseQueueDriver> } => {
    const driver = databaseQueueDriver({ database: () => engine.db(), visibilityMs: 60_000 })
    return { driver, queue: createQueue({ driver, workerId, ...(now === undefined ? {} : { now }) }) }
  }
  const reset = async (): Promise<void> => {
    await createQueueTables(engine.db())
    await engine.db().rawQuery('delete from factoria_jobs')
    await engine.db().rawQuery('delete from factoria_failed_jobs')
  }
  /** Writes a job row by hand with an actor envelope, as a buggy dispatcher or a manual edit could. */
  const insertEnvelope = (name: string, payload: unknown, actor: unknown): Promise<unknown> =>
    engine.db().rawQuery(
      `insert into factoria_jobs (queue, name, payload, attempts, available_at, created_at) values ('default', ${engine.db().dialect.placeholder(0)}, ${engine.db().dialect.placeholder(1)}, 0, 0, 0)`,
      [name, JSON.stringify({ '$fct:job': 1, payload, actor })],
    )

  it('processes a job once and deletes it', async () => {
    await reset()
    const { queue } = make()
    const seen: unknown[] = []
    const job = defineJob<{ n: number }>({ name: 'plain', handler: (payload) => { seen.push(payload) } })
    await queue.dispatch(job, { n: 1 })
    assert.equal(await queue.size(), 1)
    const result = await queue.work({ once: true })
    assert.deepEqual(result, { processed: 1, failed: 0 })
    assert.deepEqual(seen, [{ n: 1 }])
    assert.equal(await queue.size(), 0)
  })

  it('honours delayMs and named queues', async () => {
    await reset()
    let clock = 1_000_000
    const { queue } = make('w1', () => clock)
    const seen: string[] = []
    const job = defineJob<string>({ name: 'delayed', handler: (payload) => { seen.push(payload) } })
    await queue.dispatch(job, 'later', { delayMs: 5_000 })
    await queue.dispatch(job, 'mail', { queue: 'mail' })
    assert.deepEqual(await queue.work({ once: true }), { processed: 0, failed: 0 })
    assert.deepEqual(await queue.work({ once: true, queue: 'mail' }), { processed: 1, failed: 0 })
    clock += 5_000
    assert.deepEqual(await queue.work({ once: true }), { processed: 1, failed: 0 })
    assert.deepEqual(seen, ['mail', 'later'])
  })

  it('retries with backoff, then stores the failure and retries it from the failed store', async () => {
    await reset()
    let clock = 2_000_000
    const { queue } = make('w1', () => clock)
    let calls = 0
    let healthy = false
    const job = defineJob<string>({
      name: 'retrying',
      retries: 1,
      backoff: [1_000],
      handler: () => {
        calls++
        if (!healthy) throw new Error('boom')
      },
    })
    await queue.dispatch(job, 'x')
    await queue.work({ once: true })
    assert.equal(calls, 1)
    assert.deepEqual(await queue.work({ once: true }), { processed: 0, failed: 0 }, 'backoff holds the job back')
    clock += 1_000
    assert.deepEqual(await queue.work({ once: true }), { processed: 1, failed: 1 })
    assert.equal(calls, 2)

    const failed = await queue.failed()
    assert.equal(failed.length, 1)
    assert.equal(failed[0]?.name, 'retrying')
    assert.match(failed[0]?.exception ?? '', /FCT_E100|failed after 2 attempt/)

    healthy = true
    assert.equal(await queue.retry('all'), 1)
    assert.equal((await queue.failed()).length, 0)
    assert.deepEqual(await queue.work({ once: true }), { processed: 1, failed: 0 })
    assert.equal(await queue.size(), 0)
  })

  it('fails a job nobody registered with FCT_E101 in the failed store', async () => {
    await reset()
    const { queue, driver } = make()
    await driver.push({ name: 'ghost', queue: 'default', payload: {}, availableAt: 0 })
    assert.deepEqual(await queue.work({ once: true }), { processed: 1, failed: 1 })
    assert.match((await queue.failed())[0]?.exception ?? '', /Unknown job "ghost"/)
  })

  it('times out a slow attempt', async () => {
    await reset()
    const { queue } = make()
    const job = defineJob({ name: 'slow', retries: 0, timeoutMs: 30, handler: (_payload, ctx) => new Promise<void>((resolve) => { ctx.signal.addEventListener('abort', () => resolve()); setTimeout(resolve, 2_000) }) })
    await queue.dispatch(job, undefined)
    assert.deepEqual(await queue.work({ once: true }), { processed: 1, failed: 1 })
    assert.match((await queue.failed())[0]?.exception ?? '', /timed out/)
  })

  it('outbox: a rolled-back transaction never runs its job; a committed one does', async () => {
    await reset()
    const { queue } = make()
    const seen: string[] = []
    const job = defineJob<string>({ name: 'outbox', handler: (payload) => { seen.push(payload) } })

    const rolledBack = await engine.db().transaction()
    await queue.dispatch(job, 'rolled-back', { transaction: rolledBack })
    await rolledBack.rollback()

    const committed = await engine.db().transaction()
    await queue.dispatch(job, 'committed', { transaction: committed })
    await committed.commit()

    assert.equal(await queue.size(), 1)
    assert.deepEqual(await queue.work({ maxJobs: 5, once: false, pollMs: 5, signal: AbortSignal.timeout(300) }), { processed: 1, failed: 0 })
    assert.deepEqual(seen, ['committed'])
  })

  it('outbox: a callback transaction that throws drops the job', async () => {
    await reset()
    const { queue } = make()
    const job = defineJob({ name: 'outbox2', handler: () => {} })
    await assert.rejects(
      engine.db().transaction(async (trx) => {
        await queue.dispatch(job, undefined, { transaction: trx })
        throw new Error('business rule failed')
      }),
      /business rule failed/,
    )
    assert.equal(await queue.size(), 0)
  })

  it('actor: round-trips through the job row, the outbox and a retry from the failed store', async () => {
    await reset()
    const { queue } = make()
    const actor = { id: 'u-7', type: 'user', name: 'Budi' }
    const seen: unknown[] = []
    let healthy = true
    const job = defineJob<{ n: number }>({
      name: 'actor.job',
      retries: 0,
      handler: (payload, ctx) => {
        seen.push({ n: payload.n, current: currentActor(), ctx: ctx.actor })
        if (!healthy) throw new Error('down')
      },
    })
    await runWithContext(createRequestContext(), async () => {
      setActor(actor)
      await queue.dispatch(job, { n: 1 })
      const trx = await engine.db().transaction()
      await queue.dispatch(job, { n: 2 }, { transaction: trx })
      await trx.commit()
    })
    assert.deepEqual(await queue.work({ maxJobs: 2 }), { processed: 2, failed: 0 })
    assert.deepEqual(seen, [
      { n: 1, current: actor, ctx: actor },
      { n: 2, current: actor, ctx: actor },
    ])

    seen.length = 0
    healthy = false
    await runWithContext(createRequestContext({ actor }), () => queue.dispatch(job, { n: 3 }))
    assert.deepEqual(await queue.work({ once: true }), { processed: 1, failed: 1 })
    const [failed] = await queue.failed()
    assert.deepEqual(failed?.payload, { n: 3 }, 'the failed store shows the plain payload')
    assert.deepEqual(failed?.actor, actor)
    healthy = true
    assert.equal(await queue.retry('all'), 1)
    await queue.work({ once: true })
    assert.deepEqual(seen.at(-1), { n: 3, current: actor, ctx: actor }, 'the retried job runs as the same actor')
  })

  it('actor: a job without one (and a row written before 1.2.0) runs with no actor', async () => {
    await reset()
    const { queue } = make()
    const seen: unknown[] = []
    const job = defineJob<unknown>({ name: 'no.actor', handler: (payload, ctx) => { seen.push({ payload, current: currentActor(), ctx: ctx.actor }) } })
    await queue.dispatch(job, { n: 1 })
    // A legacy row: the plain payload JSON, exactly as 1.1.0 wrote it.
    await engine.db().rawQuery(`insert into factoria_jobs (queue, name, payload, attempts, available_at, created_at) values ('default', 'no.actor', '{"n":2}', 0, 0, 0)`)
    // A payload that happens to look like the envelope survives intact.
    const lookalike = { '$fct:job': 1, payload: 'x', actor: null }
    await queue.dispatch(job, lookalike)
    assert.equal((await queue.work({ maxJobs: 3 })).failed, 0)
    assert.deepEqual(seen, [
      { payload: { n: 1 }, current: undefined, ctx: undefined },
      { payload: { n: 2 }, current: undefined, ctx: undefined },
      { payload: lookalike, current: undefined, ctx: undefined },
    ])
    const rows = await engine.db().rawQuery(`select payload from factoria_jobs`)
    assert.equal(rows.rows.length, 0)
  })

  it('regression: a malformed stored actor is dropped with a warning; the job still runs', async () => {
    await reset()
    const warnings: Array<{ fields: unknown; message: string }> = []
    const driver = databaseQueueDriver({ database: () => engine.db(), logger: { warn: (fields: unknown, message?: string) => void warnings.push({ fields, message: message ?? '' }) } })
    const queue = createQueue({ driver, workerId: 'w1' })
    const seen: unknown[] = []
    const job = defineJob<unknown>({ name: 'bad.actor', retries: 0, handler: (payload, ctx) => { seen.push({ payload, current: currentActor(), ctx: ctx.actor }) } })
    queue.register(job as never)
    await insertEnvelope('bad.actor', { n: 1 }, { id: { nested: true } }) // id is not a string or number
    await insertEnvelope('bad.actor', { n: 1 }, { id: 'u1', name: 'x'.repeat(10_000) }) // oversized name
    await insertEnvelope('bad.actor', { n: 1 }, { id: '' }) // empty id
    await insertEnvelope('bad.actor', { n: 1 }, { id: 'u2', type: 42 }) // type is not a string
    await insertEnvelope('bad.actor', { n: 1 }, { id: 5, type: 'user', name: 'Ana', extra: 'ignored' }) // valid: extra fields are dropped
    assert.deepEqual(await queue.work({ maxJobs: 5 }), { processed: 5, failed: 0 })
    assert.deepEqual(seen.slice(0, 4), Array.from({ length: 4 }, () => ({ payload: { n: 1 }, current: undefined, ctx: undefined })))
    assert.deepEqual(seen[4], { payload: { n: 1 }, current: { id: 5, type: 'user', name: 'Ana' }, ctx: { id: 5, type: 'user', name: 'Ana' } })
    assert.equal(warnings.length, 4)
    assert.ok(warnings.every((warning) => /actor/i.test(warning.message)))
    assert.deepEqual((await queue.failed()).length, 0)
  })

  it('two workers never run the same job (concurrent reservers)', async () => {
    await reset()
    const total = 40
    const { driver } = make()
    for (let i = 0; i < total; i++) await driver.push({ name: 'race', queue: 'default', payload: { i }, availableAt: 0 })

    const workers = ['w1', 'w2', 'w3', 'w4']
    const claimed = new Map<number, string[]>()
    await Promise.all(
      workers.map(async (worker) => {
        for (;;) {
          const job = await driver.reserve('default', worker, Date.now())
          if (job === null) return
          const id = Number(job.id)
          claimed.set(id, [...(claimed.get(id) ?? []), worker])
          await driver.complete(job)
        }
      }),
    )
    assert.equal(claimed.size, total, 'every job was reserved')
    for (const [id, by] of claimed) assert.equal(by.length, 1, `job ${id} was reserved by ${by.join(', ')}`)
    assert.equal(await driver.size('default'), 0)
  })
})

describe('outbox across a crash (SQLite file, child process)', () => {
  it('delivers a job whose dispatching process exited right after commit', async () => {
    const file = join(dir, 'crash.sqlite')
    const child = spawn(process.execPath, ['--no-warnings', join(import.meta.dirname, 'crash-child.ts'), file], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', resolve)
      })
      assert.equal(code, 0, stderr)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
    }

    const db = openFile(file)
    const seen: unknown[] = []
    const job = defineJob<{ n: number }>({ name: 'crash.job', handler: (payload) => { seen.push(payload) } })
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => db }), jobs: [job as never] })
    assert.equal(await queue.size(), 1, 'the committed row survived the crash')
    assert.deepEqual(await queue.work({ once: true }), { processed: 1, failed: 0 })
    assert.deepEqual(seen, [{ n: 42 }])
  })
})

describe('queue plugin', () => {
  it('binds queue with the sync driver and runs jobs inline', async () => {
    await using test = await createTestApp({ plugins: [queuePlugin({ driver: 'sync' })] })
    const seen: number[] = []
    const job = defineJob<number>({ name: 'plugin.job', handler: (payload) => { seen.push(payload) } })
    await test.app.container.make('queue').dispatch(job, 5)
    assert.deepEqual(seen, [5])
  })
})

describe('worker loop', () => {
  it('stops after the current job when the signal aborts', async () => {
    const db = openFile(join(dir, 'worker.sqlite'))
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => db }) })
    const controller = new AbortController()
    const seen: number[] = []
    const job = defineJob<number>({
      name: 'sigterm',
      handler: (payload) => {
        seen.push(payload)
        if (payload === 1) controller.abort()
      },
    })
    for (const n of [1, 2, 3]) await queue.dispatch(job, n)
    const result = await queue.work({ signal: controller.signal, pollMs: 5 })
    assert.deepEqual(result, { processed: 1, failed: 0 })
    assert.deepEqual(seen, [1])
    assert.equal(await queue.size(), 2)

    const done = await queue.work({ maxJobs: 2 })
    assert.equal(done.processed, 2)
    await waitFor(async () => (await queue.size()) === 0, 'the queue to drain')
  })
})

forEachEngine('queue stats and cancel', (engine) => {
  const reset = async (): Promise<void> => {
    await createQueueTables(engine.db())
    await engine.db().rawQuery('delete from factoria_jobs')
    await engine.db().rawQuery('delete from factoria_failed_jobs')
  }

  it('stats() counts waiting, delayed, running and failed jobs per queue and globally', async () => {
    await reset()
    let clock = 5_000_000
    const driver = databaseQueueDriver({ database: () => engine.db(), visibilityMs: 60_000 })
    let releaseRunning!: () => void
    const runningGate = new Promise<void>((resolve) => { releaseRunning = resolve })
    let enteredRunning!: () => void
    const runningEntered = new Promise<void>((resolve) => { enteredRunning = resolve })

    const waitJob = defineJob({ name: 'stats.wait', handler: () => {} })
    const failJob = defineJob({ name: 'stats.fail', retries: 0, handler: () => { throw new Error('boom') } })
    const runJob = defineJob({
      name: 'stats.run',
      handler: async () => {
        enteredRunning()
        await runningGate
      },
    })
    const queue = createQueue({ driver, workerId: 'stats-w1', now: () => clock, jobs: [waitJob as never, failJob as never, runJob as never] })

    await queue.dispatch(failJob, undefined)
    await queue.work({ once: true }) // moves to failed
    await queue.dispatch(runJob, undefined)
    await queue.dispatch(waitJob, undefined)
    await queue.dispatch(waitJob, undefined, { delayMs: 10_000 })
    await queue.dispatch(waitJob, undefined, { queue: 'mail' })

    const working = queue.work({ once: true })
    await runningEntered

    assert.deepEqual(await queue.stats('default'), { waiting: 1, delayed: 1, running: 1, failed: 1 })
    assert.deepEqual(await queue.stats('mail'), { waiting: 1, delayed: 0, running: 0, failed: 0 })
    assert.deepEqual(await queue.stats(), { waiting: 2, delayed: 1, running: 1, failed: 1 })

    releaseRunning()
    await working
    assert.deepEqual(await queue.stats('default'), { waiting: 1, delayed: 1, running: 0, failed: 1 })
  })

  it('cancel(id) removes waiting or delayed jobs and refuses running or missing ones', async () => {
    await reset()
    let clock = 6_000_000
    const driver = databaseQueueDriver({ database: () => engine.db(), visibilityMs: 60_000 })
    let releaseRunning!: () => void
    const runningGate = new Promise<void>((resolve) => { releaseRunning = resolve })
    let enteredRunning!: () => void
    const runningEntered = new Promise<void>((resolve) => { enteredRunning = resolve })
    let runningId: string | number | null = null

    const waitJob = defineJob({ name: 'cancel.wait', handler: () => {} })
    const runJob = defineJob({
      name: 'cancel.run',
      handler: async (_p, ctx) => {
        runningId = ctx.jobId
        enteredRunning()
        await runningGate
      },
    })
    const queue = createQueue({ driver, workerId: 'cancel-w1', now: () => clock, jobs: [waitJob as never, runJob as never] })

    await queue.dispatch(runJob, undefined)
    await queue.dispatch(waitJob, undefined)
    await queue.dispatch(waitJob, undefined, { delayMs: 5_000 })

    const rows = await engine.db().rawQuery('select id, name from factoria_jobs order by id')
    const waitIds = rows.rows.filter((r) => String(r.name) === 'cancel.wait').map((r) => Number(r.id))
    assert.equal(waitIds.length, 2)

    const working = queue.work({ once: true })
    await runningEntered

    // Cannot cancel a running job
    assert.equal(await queue.cancel(runningId!), false)
    // Can cancel waiting and delayed jobs
    assert.equal(await queue.cancel(waitIds[0]!), true)
    assert.equal(await queue.cancel(waitIds[1]!), true)
    // Cancelling again or cancelling missing id returns false
    assert.equal(await queue.cancel(waitIds[0]!), false)
    assert.equal(await queue.cancel(999_999), false)
    assert.equal(await queue.cancel('not-a-number'), false)

    releaseRunning()
    await working
    assert.equal(await queue.size(), 0)
  })
})

describe('inject() and JobContext.logger in jobs', () => {
  class Greeter {
    greet(who: string): string {
      return `hello ${who}`
    }
  }

  it('resolves services with inject() and exposes child logger on sync and database drivers', async () => {
    const syncSeen: string[] = []
    const syncJob = defineJob<{ who: string }>({
      name: 'inject.sync',
      handler: ({ who }, ctx) => {
        const greeter = inject(Greeter)
        syncSeen.push(greeter.greet(who))
        ctx.logger.info('sync job ran')
      },
    })
    await using syncApp = await createTestApp({
      providers: [defineProvider({ name: 'greeter', register: (app) => void app.container.singleton(Greeter) })],
      plugins: [queuePlugin({ driver: 'sync', jobs: [syncJob as never] })],
    })
    await syncApp.app.container.make('queue').dispatch(syncJob, { who: 'sync' })
    assert.deepEqual(syncSeen, ['hello sync'])
    const syncLog = syncApp.logs.find('info', 'sync job ran')[0]
    assert.equal(syncLog?.job, 'inject.sync')
    assert.equal(syncLog?.jobId, null)

    const dbFile = join(dir, 'inject-db.sqlite')
    const manager = openFile(dbFile)
    await createQueueTables(manager)
    const dbSeen: Array<{ greeting: string; actorId: unknown }> = []
    const dbJob = defineJob<{ who: string }>({
      name: 'inject.db',
      handler: async ({ who }, ctx) => {
        await Promise.resolve()
        const greeter = inject(Greeter)
        dbSeen.push({ greeting: greeter.greet(who), actorId: currentActor()?.id })
        ctx.logger.info('db job ran')
      },
    })
    const driver = databaseQueueDriver({ database: () => manager, visibilityMs: 60_000 })
    await using dbApp = await createTestApp({
      providers: [defineProvider({ name: 'greeter', register: (app) => void app.container.singleton(Greeter) })],
      plugins: [queuePlugin({ driver, jobs: [dbJob as never] })],
    })
    await runWithContext(createRequestContext({ actor: { id: 77 } }), () =>
      dbApp.app.container.make('queue').dispatch(dbJob, { who: 'db' }),
    )
    assert.deepEqual(await dbApp.app.container.make('queue').work({ once: true }), { processed: 1, failed: 0 })
    assert.deepEqual(dbSeen, [{ greeting: 'hello db', actorId: 77 }])
    const dbLog = dbApp.logs.find('info', 'db job ran')[0]
    assert.equal(dbLog?.job, 'inject.db')
    assert.equal(typeof dbLog?.jobId, 'number')
  })
})
