import { definePlugin } from '@factoria-js/core'
import type { ActivityLog, ActivityLogOptions } from './contracts.ts'
import { createActivityLog, validateActivityLogOptions } from './service.ts'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    activityLog: ActivityLog
  }
}

const activityLogPlugin = definePlugin<ActivityLogOptions>({
  name: '@factoria-js/activity-log',
  register({ container, config }) {
    container.singleton('activityLog', () => createActivityLog(() => container.make('db'), config))
  },
})

/**
 * The `@factoria-js/activity-log` plugin: binds `activityLog`, the explicit business-event log, over the `'db'`
 * binding. Run `activityLogMigration()` first. Needs `database()` in the plugins array. Invalid options throw right here.
 */
export function activityLog(options: ActivityLogOptions = {}) {
  validateActivityLogOptions(options)
  return activityLogPlugin(options)
}
