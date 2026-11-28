/**
 * Child process for the outbox crash test: opens a SQLite file, dispatches a job inside a transaction,
 * commits, then exits immediately (no in-memory hook, no shutdown) — a crash right after commit.
 */
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { createQueue, createQueueTables, databaseQueueDriver, defineJob } from '../src/index.ts'

const file = process.argv[2]
if (file === undefined) throw new Error('usage: crash-child.ts <sqlite file>')

const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } }))
const job = defineJob<{ n: number }>({ name: 'crash.job', handler: () => {} })
const queue = createQueue({ driver: databaseQueueDriver({ database: () => db }) })

// The outbox writes inside the caller's transaction, so the tables must already exist (migration or deploy step).
await createQueueTables(db)
const trx = await db.transaction()
await queue.dispatch(job, { n: 42 }, { transaction: trx })
await trx.commit()
// Crash: skip db.close(), skip every hook.
process.exit(0)
