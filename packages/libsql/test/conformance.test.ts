import { after, describe, it } from 'node:test'
import { runDatabaseConformance } from '@factoria-js/database/conformance'
import { libsql } from '../src/index.ts'
import { dockerAvailable, startContainer } from './engine.ts'
import type { RunningContainer } from './engine.ts'

// libSQL server (sqld) in a throwaway container; the client talks Hrana over HTTP, no native addon.
if (!(await dockerAvailable())) {
  describe('@factoria-js/libsql conformance', () => {
    if (process.env.FCT_REQUIRE_DOCKER === '1') {
      it('needs docker (FCT_REQUIRE_DOCKER=1)', () => {
        throw new Error('FCT_REQUIRE_DOCKER=1 but the docker daemon is not reachable')
      })
    } else {
      it.skip('skipped: the docker daemon is not reachable')
    }
  })
} else {
  let engine: RunningContainer | undefined

  describe('libsql container', () => {
    after(async () => {
      await engine?.stop()
      engine = undefined
    }, { timeout: 60_000 })

    runDatabaseConformance({
      name: 'libsql',
      timeout: 180_000,
      // The case's long query is `select sleep(5)`; SQLite (and so sqld) has no sleep() function and
      // Hrana has no server-side cancel. The driver still rejects on abort (client side).
      skip: { cancellation: 'SQLite/sqld has no sleep() function to run a long query' },
      connection: async () => {
        engine = await startContainer({
          engine: 'libsql',
          image: 'ghcr.io/tursodatabase/libsql-server:latest',
          port: 8080,
          env: {},
          readyTimeout: 120_000,
          ready: async (host, port) => (await fetch(`http://${host}:${port}/health`)).ok,
        })
        return libsql({ url: `http://${engine.host}:${engine.port}` })
      },
    })
  })
}
