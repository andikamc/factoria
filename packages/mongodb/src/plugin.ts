import { definePlugin } from '@factoria/core'
import type { MongoConfig, MongoManager } from './contracts.ts'
import { createMongoManager } from './manager.ts'

declare module '@factoria/core' {
  interface ContainerBindings {
    mongo: MongoManager
  }
}

const mongoPlugin = definePlugin<MongoConfig>({
  name: '@factoria/mongodb',
  register({ container, config }) {
    container.singleton('mongo', () => createMongoManager(config))
  },
  boot({ hooks, container }) {
    hooks.on('app:terminating', async () => {
      await container.make('mongo').close()
    })
  },
})

/** The `@factoria/mongodb` plugin: binds `'mongo'` (the {@link MongoManager}); closes the client on `app:terminating`. */
export function mongo(config: MongoConfig) {
  return mongoPlugin(config)
}
