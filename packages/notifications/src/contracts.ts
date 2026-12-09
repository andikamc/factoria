/**
 * Public contracts for `@factoria-js/notifications`.
 */
import type { MailMessage } from '@factoria-js/mail/contracts'

/** Whoever receives notifications. Must be JSON-serialisable when a notification is queued. */
export interface Notifiable {
  readonly id: string | number
  readonly email?: string
  /** Phone number in E.164 form (`+` and up to 15 digits), read by the `sms` and `whatsapp` channels. */
  readonly phone?: string
  /** Browser push subscriptions, read by the `webPush` channel. Each one is stored as the browser reports it. */
  readonly pushSubscriptions?: readonly WebPushSubscription[]
}

/** A browser push subscription, as `PushManager.subscribe()` reports it: the endpoint and the two keys (base64url). */
export interface WebPushSubscription {
  readonly endpoint: string
  readonly keys: { readonly p256dh: string; readonly auth: string }
}

/** A mail draft: the recipient defaults to the notifiable's `email`. */
export type MailDraft = Omit<MailMessage, 'to'> & { readonly to?: MailMessage['to'] }

export interface NotificationInput<U extends Notifiable = Notifiable> {
  /** Stable name, stored with database rows and used to resolve queued notifications. */
  readonly type: string
  /** Channel names this notification goes to for `user`: `'mail'`, `'database'`, or any registered channel. */
  via(user: U): readonly string[]
  toMail?(user: U): MailDraft
  /** JSON-serialisable data stored in the user's inbox. */
  toDatabase?(user: U): Readonly<Record<string, unknown>>
  /**
   * Payload builders for custom channels, by channel name (e.g. `broadcast`). Read by the channel
   * through {@link Notification.payloadFor}.
   */
  readonly toChannel?: Readonly<Record<string, (user: U) => unknown>>
  /** Deliver through `@factoria-js/queue` instead of inline. Default false. */
  readonly queue?: boolean
}

export interface Notification<U extends Notifiable = Notifiable> extends NotificationInput<U> {
  readonly kind: 'notification'
  readonly queue: boolean
  payloadFor(channel: string, user: U): unknown
}

/** One delivery route. Built-ins: `mail`, `database`. Add more with `extend`. */
export interface NotificationChannel {
  send(user: Notifiable, notification: Notification): Promise<void>
}

/** A stored inbox entry. */
export interface DatabaseNotification {
  readonly id: string
  readonly notifiableId: string
  readonly type: string
  readonly data: Readonly<Record<string, unknown>>
  readonly readAt: Temporal.Instant | null
  readonly createdAt: Temporal.Instant
}

export interface Inbox {
  /** All entries of a user, newest first. */
  all(user: Notifiable): Promise<readonly DatabaseNotification[]>
  unread(user: Notifiable): Promise<readonly DatabaseNotification[]>
  /** Marks one entry read. Returns false when the id is unknown or already read. */
  markAsRead(id: string): Promise<boolean>
  /** Marks all unread entries of a user read; returns how many. */
  markAllAsRead(user: Notifiable): Promise<number>
}

export interface Notifications extends Inbox {
  /** Sends `notification` to `user` on each channel of `via`, inline or queued (`queue: true`). */
  notify<U extends Notifiable>(user: U, notification: Notification<U>): Promise<void>
  /** Registers a channel under `name` (the extension point other packages, e.g. broadcast, use). */
  extend(name: string, channel: NotificationChannel): void
  /** Registers notifications so a queue worker can resolve them by `type`. */
  register(...notifications: readonly Notification<never>[]): void
  readonly channels: readonly string[]
}
