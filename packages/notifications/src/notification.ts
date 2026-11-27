import type { Notifiable, Notification, NotificationInput } from './contracts.ts'

/** Defines a notification: where it goes (`via`) and what each channel receives. */
export function defineNotification<U extends Notifiable = Notifiable>(input: NotificationInput<U>): Notification<U> {
  if (input.type.trim() === '') throw new RangeError('A notification needs a non-empty type.')
  return {
    ...input,
    kind: 'notification',
    queue: input.queue ?? false,
    payloadFor(channel, user) {
      if (channel === 'mail') return input.toMail?.(user)
      if (channel === 'database') return input.toDatabase?.(user)
      return input.toChannel?.[channel]?.(user)
    },
  }
}
