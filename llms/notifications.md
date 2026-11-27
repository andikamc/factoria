# @factoria/notifications

- **Version**: `1.0.0`
- **Directory**: `packages/notifications`
- **Description**: Factoria notifications: mail and database channels, optional queueing, channel registry

## README

# @factoria/notifications

One notification, several channels: mail and a database inbox are built in, and `extend` adds more.

## Define and send

```ts
import { database, defineDatabaseConfig, sqlite } from '@factoria/database'
import { mail, smtp } from '@factoria/mail'
import { defineNotification, notifications } from '@factoria/notifications'
import type { Notifiable } from '@factoria/notifications'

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
import type { Notifications } from '@factoria/notifications'

export async function readInbox(service: Notifications, user: { id: number }): Promise<number> {
  const unread = await service.unread(user)
  for (const entry of unread) await service.markAsRead(entry.id)
  return unread.length
}
```

`all(user)`, `unread(user)`, `markAsRead(id)` and `markAllAsRead(user)` only touch the rows of that user.

## Queue a notification

Set `queue: true` and install `queue()` from `@factoria/queue`: `notify` then dispatches one job and returns; a worker (`fct queue:work`) delivers it on every channel. List the notification in `notifications({ notifications: [...] })` so a worker can resolve it by `type`.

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

## Public entry point

`packages/notifications/src/index.ts`

```ts
/**
 * Public API of `@factoria/notifications`: mail and database channels, an inbox with
 * `unread`/`markAsRead`, optional queueing through `@factoria/queue`, and `extend` for more channels.
 */
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria/database'
import type {} from '@factoria/mail'
import type {} from '@factoria/queue'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { createDatabaseInbox, inboxTableSql } from './inbox.ts'
export type { DatabaseInbox, InboxOptions } from './inbox.ts'
export { createNotifications } from './manager.ts'
export type { NotificationsOptions } from './manager.ts'
export { defineNotification } from './notification.ts'
export { notifications } from './plugin.ts'
export type { NotificationsConfig } from './plugin.ts'
```
