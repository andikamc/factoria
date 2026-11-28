/** The built-in engines for ORM tests: SQLite (the default, ADR 0011) always; MySQL (on MySQL and MariaDB servers) and PostgreSQL need docker. */
import { after, before, describe } from 'node:test'
import type { ConnectionConfig, DatabaseManager } from '@factoria-js/database'
import { createDatabaseManager, defineDatabaseConfig, mysql, postgres, sqlite } from '@factoria-js/database'
import { dockerAvailable, startEngine } from '@factoria-js/database/conformance'
import type { RunningEngine } from '@factoria-js/database/conformance'

/** A run: the engine name apps configure, plus the server it runs against for `mysql`. */
export type EngineName = 'sqlite' | 'mysql' | 'mysql (MariaDB server)' | 'postgres'

export interface EngineHandle {
  readonly name: EngineName
  db(): DatabaseManager
}

// Decided once, at load time, so a missing docker skips whole suites instead of failing hooks.
const docker = await dockerAvailable().then((available) => available || process.env.FCT_REQUIRE_DOCKER === '1')

/**
 * Registers `suite` once per engine, each with a fresh database. Without docker the MySQL (both servers)
 * and PostgreSQL suites are skipped, unless FCT_REQUIRE_DOCKER=1 (then a missing docker fails).
 */
export function forEachEngine(title: string, suite: (engine: EngineHandle) => void): void {
  for (const name of ['sqlite', 'mysql', 'mysql (MariaDB server)', 'postgres'] as const) {
    const skip = name !== 'sqlite' && !docker ? 'docker is not available' : false
    describe(`${title} [${name}]`, { timeout: 180_000, skip }, () => {
      let running: RunningEngine | undefined
      let manager: DatabaseManager | undefined
      before(async () => {
        let config: ConnectionConfig
        if (name === 'sqlite') config = sqlite({ file: ':memory:' })
        else {
          running = await startEngine(name === 'mysql (MariaDB server)' ? 'mariadb-server' : name)
          config = name === 'postgres' ? postgres({ url: running.url }) : mysql({ url: running.url })
        }
        manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: config } }))
      })
      after(async () => {
        await manager?.close()
        await running?.stop()
      })
      suite({
        name,
        db: () => {
          if (manager === undefined) throw new Error(`${name} is not available`)
          return manager
        },
      })
    })
  }
}
