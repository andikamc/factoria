import { after, describe, it } from 'node:test'
import { mysql } from '../src/drivers/index.ts'
import { runDatabaseConformance } from '../src/conformance/index.ts'
import { dockerAvailable, startEngine } from '../src/conformance/engines.ts'
import type { RunningEngine } from '../src/conformance/engines.ts'

// CI entry: the `mysql` engine against a MariaDB 11.4 server, in a throwaway container started with the
// docker CLI (ADR 0009). MariaDB has no factory of its own: `mysql()` is the one name (ADR 0012).
// Without docker the suite is skipped with the reason, unless FCT_REQUIRE_DOCKER=1 (then it fails).
if (!(await dockerAvailable())) {
  describe('@factoria-js/database conformance: mysql (MariaDB server)', () => {
    if (process.env.FCT_REQUIRE_DOCKER === '1') {
      it('needs docker (FCT_REQUIRE_DOCKER=1)', () => {
        throw new Error('FCT_REQUIRE_DOCKER=1 but the docker daemon is not reachable')
      })
    } else {
      it.skip('skipped: the docker daemon is not reachable')
    }
  })
} else {
  let engine: RunningEngine | undefined

  describe('mysql on a MariaDB server', () => {
    after(async () => {
      await engine?.stop()
      engine = undefined
    }, { timeout: 60_000 })

    runDatabaseConformance({
      name: 'mysql (MariaDB 11.4 server)',
      timeout: 120_000,
      connection: async () => {
        engine = await startEngine('mariadb-server')
        return mysql({ url: engine.url })
      },
    })
  })
}
