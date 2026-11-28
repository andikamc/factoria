import { definePlugin } from '@factoria-js/core'
import type { StorageConfig, StorageManager } from './contracts.ts'
import { createStorageManager } from './manager.ts'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    storage: StorageManager
  }
}

const storagePlugin = definePlugin<StorageConfig>({
  name: '@factoria-js/storage',
  register({ container, config }) {
    container.singleton('storage', () => createStorageManager(config))
  },
})

/** The `@factoria-js/storage` plugin: binds `'storage'` (the {@link StorageManager}). */
export function storage(config: StorageConfig) {
  return storagePlugin(config)
}
