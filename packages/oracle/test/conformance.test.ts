import { after, describe, it } from 'node:test'
import { runDatabaseConformance } from '@factoria-js/database/conformance'
import { oracle } from '../src/index.ts'
import { dockerAvailable, startContainer } from './engine.ts'
import type { RunningContainer } from './engine.ts'

// Oracle Database 23ai Free in a throwaway container (native arm64 image); the client is node-oracledb in
// thin mode (pure JavaScript, no Instant Client).
const PASSWORD = 'FctConformance2026'
const SERVICE = 'FREEPDB1'

if (!(await dockerAvailable())) {
  describe('@factoria-js/oracle conformance', () => {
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

  describe('oracle container', () => {
    after(async () => {
      await engine?.stop()
      engine = undefined
    }, { timeout: 60_000 })

    runDatabaseConformance({
      name: 'oracle',
      timeout: 300_000,
      connection: async () => {
        engine = await startContainer({
          engine: 'oracle',
          image: process.env.FCT_ORACLE_IMAGE ?? 'gvenzl/oracle-free:23-slim',
          port: 1521,
          env: { ORACLE_PASSWORD: PASSWORD, APP_USER: 'fct', APP_USER_PASSWORD: PASSWORD },
          readyTimeout: 300_000,
          ready: async (host, port) => {
            const { default: oracledb } = await import('oracledb')
            const connection = await oracledb.getConnection({ user: 'fct', password: PASSWORD, connectString: `${host}:${port}/${SERVICE}` })
            try {
              await connection.execute('select 1 from dual')
              return true
            } finally {
              await connection.close()
            }
          },
        })
        return oracle({ host: engine.host, port: engine.port, serviceName: SERVICE, user: 'fct', password: PASSWORD })
      },
    })
  })
}
