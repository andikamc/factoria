import { FactoriaError } from '@factoria-js/core'
import type { Notifiable, Notification, NotificationChannel } from './contracts.ts'

/** A WhatsApp template message: the approved template name, its language and the filled-in components. */
export interface WhatsAppTemplate {
  readonly name: string
  /** BCP 47 language code of the approved template, e.g. `en_US`. */
  readonly language: string
  /** Meta's `components` array, passed through unchanged. */
  readonly components?: readonly unknown[]
}

/** A provider sends one message and returns the provider's id for it. Tokens never appear in its errors. */
export interface MessageProvider<M = string> {
  send(to: string, message: M): Promise<{ readonly id: string }>
}

/** Options shared by the provider factories. */
export interface ProviderOptions {
  /** Replaces the global `fetch`, for tests or a proxy. */
  readonly fetch?: typeof fetch
}

const E164 = /^\+[1-9]\d{1,14}$/

/** True for a phone number in E.164 form: `+` then up to 15 digits, no leading zero after `+`. */
export function isE164(value: string): boolean {
  return E164.test(value)
}

function assertE164(to: string, provider: string): void {
  if (!isE164(to)) throw new FactoriaError('FCT_E160', 'The phone number is not in E.164 form (+ and up to 15 digits).', { meta: { provider }, expose: false })
}

/** A provider refusal names the provider, its HTTP status and its error code, never the request or its credentials. */
function refused(provider: string, status: number, code: unknown): FactoriaError {
  return new FactoriaError('FCT_E160', `${provider} refused the message (HTTP ${status}).`, {
    meta: { provider, providerStatus: status, ...(typeof code === 'number' || typeof code === 'string' ? { providerCode: code } : {}) },
    expose: false,
  })
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.json()
    return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** Twilio's REST API (SMS and WhatsApp share it). Basic auth with the account SID and auth token. */
function twilioProvider(name: string, options: TwilioOptions, prefix: '' | 'whatsapp:'): MessageProvider {
  if (options.accountSid === '' || options.authToken === '') throw new RangeError('Twilio needs an account SID and an auth token.')
  const from = prefix === '' ? options.from : `whatsapp:${options.from.replace(/^whatsapp:/, '')}`
  if (options.from === '') throw new RangeError('Twilio needs a sender number.')
  const send = options.fetch ?? fetch
  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(options.accountSid)}/Messages.json`
  const authorization = `Basic ${Buffer.from(`${options.accountSid}:${options.authToken}`).toString('base64')}`
  return {
    async send(to, message) {
      assertE164(to, name)
      const form = new URLSearchParams({ To: `${prefix}${to}`, From: from, Body: message })
      let response: Response
      try {
        response = await send(url, { method: 'POST', headers: { authorization, 'content-type': 'application/x-www-form-urlencoded' }, body: form })
      } catch {
        throw new FactoriaError('FCT_E160', `${name} could not be reached.`, { meta: { provider: name }, expose: false })
      }
      const body = await readJson(response)
      if (!response.ok) throw refused(name, response.status, body.code)
      if (typeof body.sid !== 'string') throw new FactoriaError('FCT_E160', `${name} answered without a message id.`, { meta: { provider: name, providerStatus: response.status }, expose: false })
      return { id: body.sid }
    },
  }
}

export interface TwilioOptions extends ProviderOptions {
  readonly accountSid: string
  readonly authToken: string
  /** The sender: a Twilio number in E.164 form. */
  readonly from: string
}

/** Twilio SMS: `sms({ provider: twilio({ accountSid, authToken, from: '+15550001111' }) })`. */
export function twilio(options: TwilioOptions): MessageProvider {
  return twilioProvider('twilio', options, '')
}

/** Twilio WhatsApp: the same API with `whatsapp:` on both numbers. The sender must be a WhatsApp-enabled number. */
export function twilioWhatsApp(options: TwilioOptions): MessageProvider<string> {
  return twilioProvider('twilio-whatsapp', options, 'whatsapp:')
}

export interface WhatsAppCloudOptions extends ProviderOptions {
  /** The WhatsApp Business phone number ID (not the phone number). */
  readonly phoneNumberId: string
  /** A system user access token. Sent only in the `Authorization` header. */
  readonly accessToken: string
  /** Graph API version. Default `v21.0`. */
  readonly version?: string
}

/**
 * WhatsApp Cloud API (Meta Graph `/{phone-number-id}/messages`): text messages inside the customer-service
 * window, or an approved template anywhere.
 */
export function whatsAppCloud(options: WhatsAppCloudOptions): MessageProvider<string | WhatsAppTemplate> {
  if (options.phoneNumberId === '' || options.accessToken === '') throw new RangeError('WhatsApp Cloud needs a phone number ID and an access token.')
  const send = options.fetch ?? fetch
  const version = options.version ?? 'v21.0'
  const url = `https://graph.facebook.com/${version}/${encodeURIComponent(options.phoneNumberId)}/messages`
  return {
    async send(to, message) {
      assertE164(to, 'whatsapp-cloud')
      const payload =
        typeof message === 'string'
          ? { messaging_product: 'whatsapp', to: to.slice(1), type: 'text', text: { body: message } }
          : { messaging_product: 'whatsapp', to: to.slice(1), type: 'template', template: { name: message.name, language: { code: message.language }, ...(message.components === undefined ? {} : { components: message.components }) } }
      let response: Response
      try {
        response = await send(url, { method: 'POST', headers: { authorization: `Bearer ${options.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify(payload) })
      } catch {
        throw new FactoriaError('FCT_E160', 'WhatsApp Cloud could not be reached.', { meta: { provider: 'whatsapp-cloud' }, expose: false })
      }
      const body = await readJson(response)
      if (!response.ok) {
        const error = body.error as { code?: unknown } | undefined
        throw refused('whatsapp-cloud', response.status, error?.code)
      }
      const first = (body.messages as readonly { id?: unknown }[] | undefined)?.[0]
      if (typeof first?.id !== 'string') throw new FactoriaError('FCT_E160', 'WhatsApp Cloud answered without a message id.', { meta: { provider: 'whatsapp-cloud', providerStatus: response.status }, expose: false })
      return { id: first.id }
    },
  }
}

/** Channel options for `sms()` and `whatsapp()`. */
export interface MessagingChannelOptions<M> {
  readonly provider: MessageProvider<M>
}

/**
 * An SMS channel: `user.phone` is the recipient, and the payload comes from `toChannel.sms(user)` as a string.
 * Register it with `notifications.extend('sms', sms({ provider }))`.
 */
export function sms(options: MessagingChannelOptions<string>): NotificationChannel {
  return messagingChannel('sms', options.provider, (notification: Notification, user: Notifiable) => notification.payloadFor('sms', user))
}

/**
 * A WhatsApp channel: payload from `toChannel.whatsapp(user)`, either a string (text) or a {@link WhatsAppTemplate}.
 * Use it with a provider that accepts both, such as {@link whatsAppCloud}; {@link twilioWhatsApp} takes text only.
 */
export function whatsapp(options: MessagingChannelOptions<string | WhatsAppTemplate>): NotificationChannel {
  return messagingChannel('whatsapp', options.provider, (notification: Notification, user: Notifiable) => notification.payloadFor('whatsapp', user))
}

function messagingChannel<M>(channel: string, provider: MessageProvider<M>, payloadOf: (notification: Notification, user: Notifiable) => unknown): NotificationChannel {
  return {
    async send(user, notification) {
      if (user.phone === undefined) {
        throw new FactoriaError('FCT_E103', `Notification "${notification.type}" uses the ${channel} channel, but user ${user.id} has no phone.`, { meta: { notification: notification.type }, expose: false })
      }
      const message = payloadOf(notification, user)
      if (message === undefined) throw new TypeError(`Notification "${notification.type}" uses the ${channel} channel but has no toChannel.${channel}().`)
      await provider.send(user.phone, message as M)
    },
  }
}
