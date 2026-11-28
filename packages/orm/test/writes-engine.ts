/** Runs the writes suite against a real server in a throwaway container (the conformance-mysql.test.ts pattern). */
import { after, before, describe, it } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, mysql, postgres } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { dockerAvailable, startEngine } from '@factoria-js/database/conformance'
import type { EngineName, RunningEngine } from '@factoria-js/database/conformance'
import { writesSuite } from './writes-suite.ts'

export async function writesOnEngine(engine: EngineName): Promise<void> {
  const title = `@factoria-js/orm writes [${engine}]`
  // Without docker the suite is skipped with the reason, unless FCT_REQUIRE_DOCKER=1 (then it fails).
  if (!(await dockerAvailable())) {
    describe(title, () => {
      if (process.env.FCT_REQUIRE_DOCKER === '1') {
        it('needs docker (FCT_REQUIRE_DOCKER=1)', () => {
          throw new Error('FCT_REQUIRE_DOCKER=1 but the docker daemon is not reachable')
        })
      } else {
        it.skip('skipped: the docker daemon is not reachable')
      }
    })
    return
  }
  describe(title, { timeout: 300_000 }, () => {
    let running: RunningEngine | undefined
    let db: DatabaseManager | undefined
    before(async () => {
      running = await startEngine(engine, { timeout: 180_000 })
      const connection = engine === 'postgres' ? postgres({ url: running.url }) : mysql({ url: running.url })
      db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: { ...connection, pool: { max: 10 } } } }))
    }, { timeout: 240_000 })
    after(async () => {
      await db?.close()
      await running?.stop()
    }, { timeout: 60_000 })
    // More callers than pooled connections, so the inserts really race on the server.
    writesSuite({ db: () => db!, concurrency: 24, repeatableRead: engine === 'postgres' })
  })
}
