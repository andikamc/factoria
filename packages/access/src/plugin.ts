import { definePlugin } from '@factoria-js/core'
import type { AccessOptions } from './contracts.ts'
import { createAccess } from './service.ts'
import { validateOptions } from './validate.ts'

const accessPlugin = definePlugin<AccessOptions>({
  name: '@factoria-js/access',
  register({ container, config }) {
    container.singleton('access', () => createAccess(() => container.make('db'), config))
  },
})

/**
 * The `@factoria-js/access` plugin: binds `access` (the roles and permissions service) over the `'db'` binding.
 * Run `accessMigration()` first. Needs `database()` in the plugins array. Invalid options throw right here.
 */
export function access(options: AccessOptions = {}) {
  validateOptions(options)
  return accessPlugin(options)
}
