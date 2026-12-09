# @factoria-js/notifications

- **Version**: `1.1.0`
- **Directory**: `packages/notifications`
- **Description**: Factoria notifications: mail and database channels, optional queueing, channel registry

## README

# @factoria-js/notifications

One notification, several channels: mail and a database inbox are built in, and `extend` adds more.

## Define and send

```ts
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { mail, smtp } from '@factoria-js/mail'
import { defineNotification, notifications } from '@factoria-js/notifications'
import type { Notifiable } from '@factoria-js/notifications'

interface User extends Notifiable {
  readonly name: string
}

export const invoicePaid = defineNotification<User>({
  type: 'invoice.paid',
  via: (user) => (user.email === undefined ? ['database'] : ['mail', 'database']),
  toMail: (user) => ({ subject: `Thanks ${user.name}`, text: 'Your invoice was paid.' }),
  toDatabase: (user) => ({ message: `Invoice paid by ${user.name}` }),
})

export const plugins = [
  database(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: 'app.sqlite' }) } })),
  mail({ from: 'noreply@factoria.id', transport: smtp({ host: 'smtp.example.com', port: 587, requireTLS: true }) }),
  notifications({ notifications: [invoicePaid as never] }),
]
```

`await notifications.notify(user, invoicePaid)` mails `user.email` (the draft's `to` defaults to it; a user without an email and a `mail` channel is FCT_E103) and stores an inbox row in `factoria_notifications`. An unknown channel name is refused before anything is sent.

## Inbox

```ts
import type { Notifications } from '@factoria-js/notifications'

export async function readInbox(service: Notifications, user: { id: number }): Promise<number> {
  const unread = await service.unread(user)
  for (const entry of unread) await service.markAsRead(entry.id)
  return unread.length
}
```

`all(user)`, `unread(user)`, `markAsRead(id)` and `markAllAsRead(user)` only touch the rows of that user.

## Queue a notification

Set `queue: true` and install `queue()` from `@factoria-js/queue`: `notify` then dispatches one job and returns; a worker (`fct queue:work`) delivers it on every channel. List the notification in `notifications({ notifications: [...] })` so a worker can resolve it by `type`.

## More channels

<!-- no-test -->
```ts
notifications.extend('broadcast', {
  async send(user, notification) {
    publish(`user.${user.id}`, notification.payloadFor('broadcast', user))
  },
})
```

A notification supplies the payload for a custom channel with `toChannel: { broadcast: (user) => ({ … }) }`.

## Web push

`webPush` sends a browser push notification (RFC 8030) with payload encryption (RFC 8291, `aes128gcm` from RFC 8188) and VAPID authentication (RFC 8292). It uses only `node:crypto` and `fetch`.

<!-- no-test -->
```ts
import { defineNotification, generateVapidKeys, notifications, webPush } from '@factoria-js/notifications'

const keys = generateVapidKeys() // run once; store both keys in configuration

const pushed = webPush({
  vapid: { publicKey: keys.publicKey, privateKey: keys.privateKey, subject: 'mailto:ops@factoria.id' },
  onExpired: async (subscription, user) => {
    await deleteSubscription(user.id, subscription.endpoint) // the push service said this one is gone (404 or 410)
  },
})
```

The notifiable supplies its subscriptions as `pushSubscriptions` (the `endpoint` and `keys` that `PushManager.subscribe()` returns). A notification supplies `toChannel: { webPush: (user) => ({ … }) }`. Register the channel with `notifications.extend('webPush', pushed)`. Options: `ttl` (default 86 400 s), `urgency`, `topic`, and `fetch` for tests.

## SMS and WhatsApp

`sms` and `whatsapp` send to `user.phone`, which must be E.164 (`+` and up to 15 digits). Each takes a provider: `twilio` (SMS), `twilioWhatsApp` (WhatsApp through Twilio, text only), or `whatsAppCloud` (Meta's WhatsApp Cloud API, text or an approved template).

<!-- no-test -->
```ts
import { sms, twilio, whatsapp, whatsAppCloud } from '@factoria-js/notifications'

notifications.extend('sms', sms({ provider: twilio({ accountSid, authToken, from: '+15550001111' }) }))
notifications.extend('whatsapp', whatsapp({ provider: whatsAppCloud({ phoneNumberId, accessToken }) }))
```

A provider refusal raises `FCT_E160` with the HTTP status and the provider's error code in `meta`. Credentials are never included in an error, its message or its `meta`.

## Public entry point

`packages/notifications/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/notifications`: mail and database channels, an inbox with
 * `unread`/`markAsRead`, optional queueing through `@factoria-js/queue`, and `extend` for more channels.
 */
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/database'
import type {} from '@factoria-js/mail'
import type {} from '@factoria-js/queue'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { createDatabaseInbox, inboxTableSql } from './inbox.ts'
export type { DatabaseInbox, InboxOptions } from './inbox.ts'
export { createNotifications } from './manager.ts'
export type { NotificationsOptions } from './manager.ts'
export { defineNotification } from './notification.ts'
export { notifications } from './plugin.ts'
export type { NotificationsConfig } from './plugin.ts'
export { encryptWebPush, generateVapidKeys, vapidAuthorization, webPush } from './web-push.ts'
export type { VapidKeys, WebPushOptions } from './web-push.ts'
export { isE164, sms, twilio, twilioWhatsApp, whatsapp, whatsAppCloud } from './messaging.ts'
export type { MessageProvider, MessagingChannelOptions, ProviderOptions, TwilioOptions, WhatsAppCloudOptions, WhatsAppTemplate } from './messaging.ts'
```
