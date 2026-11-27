import { definePlugin } from '@factoria/core'
import type { StorageConfig, StorageManager } from './contracts.ts'
import { createStorageManager } from './manager.ts'

declare module '@factoria/core' {
  interface ContainerBindings {
    storage: StorageManager
  }
}

const storagePlugin = definePlugin<StorageConfig>({
  name: '@factoria/storage',
  register({ container, config }) {
    container.singleton('storage', () => createStorageManager(config))
  },
})

/** The `@factoria/storage` plugin: binds `'storage'` (the {@link StorageManager}). */
export function storage(config: StorageConfig) {
  return storagePlugin(config)
}
