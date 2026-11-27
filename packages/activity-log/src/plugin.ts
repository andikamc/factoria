import { definePlugin } from '@factoria/core'
import type { ActivityLog, ActivityLogOptions } from './contracts.ts'
import { createActivityLog, validateActivityLogOptions } from './service.ts'

declare module '@factoria/core' {
  interface ContainerBindings {
    activityLog: ActivityLog
  }
}

const activityLogPlugin = definePlugin<ActivityLogOptions>({
  name: '@factoria/activity-log',
  register({ container, config }) {
    container.singleton('activityLog', () => createActivityLog(() => container.make('db'), config))
  },
})

/**
 * The `@factoria/activity-log` plugin: binds `activityLog`, the explicit business-event log, over the `'db'`
 * binding. Run `activityLogMigration()` first. Needs `database()` in the plugins array. Invalid options throw right here.
 */
export function activityLog(options: ActivityLogOptions = {}) {
  validateActivityLogOptions(options)
  return activityLogPlugin(options)
}
