import { definePlugin } from '@factoria-js/core'
import { createFlagClient } from './client.ts'
import type { FlagsConfig } from './contracts.ts'
import { createDatabaseFlagProvider } from './database-provider.ts'

const flagsPlugin = definePlugin<FlagsConfig | undefined, FlagsConfig>({
  name: '@factoria-js/flags',
  config: {
    '~standard': {
      version: 1,
      vendor: 'factoria',
      validate: (value) => ({ value: (value ?? {}) as FlagsConfig }),
    },
  },
  register({ container, config }) {
    container.singleton('flags', () =>
      createFlagClient(
        config.provider ?? createDatabaseFlagProvider({ database: () => container.make('db'), ...(config.table === undefined ? {} : { table: config.table }) }),
        config.defaultContext,
      ),
    )
  },
})

/** The `@factoria-js/flags` plugin: binds `'flags'`. Without a `provider` it reads the `factoria_feature_flags` table of the `'db'` binding. */
export function flags(config?: FlagsConfig) {
  return flagsPlugin(config)
}
