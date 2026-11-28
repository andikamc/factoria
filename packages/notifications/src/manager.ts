import { FactoriaError } from '@factoria-js/core'
import type { Job, Queue } from '@factoria-js/queue/contracts'
import { defineJob } from '@factoria-js/queue'
import type { Mailer } from '@factoria-js/mail/contracts'
import type { Notifiable, Notification, NotificationChannel, Notifications } from './contracts.ts'
import type { DatabaseInbox } from './inbox.ts'

export interface NotificationsOptions {
  readonly inbox: DatabaseInbox
  readonly mail: () => Mailer
  /** Needed only for `queue: true` notifications. */
  readonly queue?: () => Queue | undefined
}

interface QueuedPayload {
  readonly type: string
  readonly user: Notifiable
}

const JOB_NAME = 'factoria.notification'

function unknownChannel(name: string, notification: string): FactoriaError {
  return new FactoriaError('FCT_E103', `Notification "${notification}" names the channel "${name}", which is not registered.`, { meta: { channel: name, notification }, expose: false })
}

/** Builds the notification service with the `mail` and `database` channels registered. */
export function createNotifications(options: NotificationsOptions): Notifications & { readonly job: Job<QueuedPayload> } {
  const channels = new Map<string, NotificationChannel>()
  const known = new Map<string, Notification<never>>()

  channels.set('database', {
    async send(user, notification) {
      const data = notification.payloadFor('database', user)
      if (data === undefined) throw new TypeError(`Notification "${notification.type}" uses the database channel but has no toDatabase().`)
      await options.inbox.add(user, notification.type, data as Readonly<Record<string, unknown>>)
    },
  })

  channels.set('mail', {
    async send(user, notification) {
      const draft = notification.payloadFor('mail', user) as ReturnType<NonNullable<Notification['toMail']>> | undefined
      if (draft === undefined) throw new TypeError(`Notification "${notification.type}" uses the mail channel but has no toMail().`)
      const to = draft.to ?? user.email
      if (to === undefined) {
        throw new FactoriaError('FCT_E103', `Notification "${notification.type}" cannot be mailed: user ${user.id} has no email.`, { meta: { notification: notification.type }, expose: false })
      }
      await options.mail().send({ ...draft, to })
    },
  })

  async function deliver(user: Notifiable, notification: Notification): Promise<void> {
    // Resolve every channel first so a typo fails before anything is sent.
    const targets = notification.via(user).map((name) => {
      const channel = channels.get(name)
      if (channel === undefined) throw unknownChannel(name, notification.type)
      return channel
    })
    for (const channel of targets) await channel.send(user, notification)
  }

  const job = defineJob<QueuedPayload>({
    name: JOB_NAME,
    async handler({ type, user }) {
      const notification = known.get(type)
      if (notification === undefined) {
        throw new FactoriaError('FCT_E101', `Queued notification "${type}" is not registered. Call notifications.register() in every worker.`, { meta: { type }, expose: false })
      }
      await deliver(user, notification as unknown as Notification)
    },
  })

  return {
    job,
    get channels() {
      return [...channels.keys()]
    },
    extend(name, channel) {
      channels.set(name, channel)
    },
    register(...notifications) {
      for (const notification of notifications) known.set(notification.type, notification)
    },
    async notify<U extends Notifiable>(user: U, notification: Notification<U>): Promise<void> {
      const generic = notification as unknown as Notification
      if (!notification.queue) return deliver(user, generic)
      const queue = options.queue?.()
      if (queue === undefined) {
        throw new FactoriaError('FCT_E103', `Notification "${notification.type}" is queued, but the queue() plugin is not installed.`, { meta: { notification: notification.type }, expose: false })
      }
      known.set(notification.type, notification as unknown as Notification<never>)
      queue.register(job as unknown as Job<never>)
      await queue.dispatch(job, { type: notification.type, user })
    },
    all: (user) => options.inbox.all(user),
    unread: (user) => options.inbox.unread(user),
    markAsRead: (id) => options.inbox.markAsRead(id),
    markAllAsRead: (user) => options.inbox.markAllAsRead(user),
  }
}
