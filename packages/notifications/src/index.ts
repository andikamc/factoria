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
