import { definePlugin } from '@factoria-js/core'
import type { Notification, Notifications } from './contracts.ts'
import { createDatabaseInbox } from './inbox.ts'
import { createNotifications } from './manager.ts'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    notifications: Notifications
  }
}

/** Configuration of `notifications()`. */
export interface NotificationsConfig {
  /** Notifications that queue workers must be able to resolve by `type`. */
  readonly notifications?: readonly Notification<never>[]
  /** Database connection name for the inbox (default connection when omitted). */
  readonly connection?: string
  readonly table?: string
}

const notificationsPlugin = definePlugin<NotificationsConfig>({
  name: '@factoria-js/notifications',
  register({ container, config }) {
    container.singleton('notifications', () => {
      const inbox = createDatabaseInbox({
        database: () => {
          const manager = container.make('db')
          return config.connection === undefined ? manager : manager.connection(config.connection)
        },
        ...(config.table === undefined ? {} : { table: config.table }),
      })
      const service = createNotifications({
        inbox,
        mail: () => container.make('mail'),
        queue: () => (container.has('queue') ? container.make('queue') : undefined),
      })
      service.register(...(config.notifications ?? []))
      return service
    })
  },
  boot({ container }) {
    // Workers resolve queued notifications by type: make sure the job is known to the queue.
    if (container.has('queue')) {
      const service = container.make('notifications') as ReturnType<typeof createNotifications>
      container.make('queue').register(service.job as never)
    }
  },
})

/** The `@factoria-js/notifications` plugin: binds `'notifications'` with `mail` and `database` channels. */
export function notifications(config: NotificationsConfig = {}) {
  return notificationsPlugin(config)
}
