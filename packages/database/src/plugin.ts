import { definePlugin } from '@factoria-js/core'
import { createDatabaseCommands } from './commands.ts'
import type { DatabaseConfig, DatabaseManager, DatabasePluginOptions } from './contracts.ts'
import { createDatabaseManager } from './manager.ts'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    db: DatabaseManager
  }
}

const CHECK_TIMEOUT = 5000

interface DatabasePluginInput {
  readonly config: DatabaseConfig
  readonly options: DatabasePluginOptions
}

const PLUGIN_OPTIONS = new WeakMap<object, DatabasePluginOptions>()

/** Returns the `DatabasePluginOptions` registered for `container`, if `database()` was registered there. */
export function pluginOptionsOf(container: object): DatabasePluginOptions | undefined {
  return PLUGIN_OPTIONS.get(container)
}

const databasePlugin = definePlugin<DatabasePluginInput>({
  name: '@factoria-js/database',
  register({ container, config, logger }) {
    PLUGIN_OPTIONS.set(container, config.options)
    // A singleton with Symbol.asyncDispose: the container closes every opened connection at
    // shutdown, after every plugin's shutdown() ran (so plugins may still query there).
    container.singleton('db', () => {
      const manager = createDatabaseManager(config.config, { logger })
      return Object.assign(manager, { [Symbol.asyncDispose]: () => manager.close() })
    })
  },
  boot({ container, extend, config }) {
    for (const command of createDatabaseCommands(config.options)) extend.command(command)
    extend.check({
      id: 'database.connections',
      title: 'Database connections answer',
      deployOnly: true,
      async run() {
        const db = container.make('db')
        const failures: string[] = []
        for (const name of db.names) {
          try {
            await db.connection(name).rawQuery('select 1', [], { signal: AbortSignal.timeout(CHECK_TIMEOUT) })
          } catch (error) {
            // FCT_E070 messages name host and database, never credentials.
            failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        return failures.length === 0
          ? { status: 'pass', message: `${db.names.length} connection(s) answered` }
          : { status: 'fail', message: failures.join('; '), hint: 'Check config/database.ts and that each database server is reachable from this host.' }
      },
    })
  },
})

/**
 * The `@factoria-js/database` plugin: binds `'db'` (the DatabaseManager), a deploy check for every
 * connection and the `migrate`, `migrate:rollback`, `migrate:status`, `db:seed` and `db:wipe` commands.
 */
export function database(config: DatabaseConfig, options: DatabasePluginOptions = {}) {
  return databasePlugin({ config, options })
}
