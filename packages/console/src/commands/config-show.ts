import { redact } from '@factoria-js/core'
import { defineCommand } from '../command.ts'

/**
 * Key fragments that are configuration secrets but not credentials in log lines, so core's
 * redactor does not cover them: `pass` (e.g. `database.pass`) and generic `key` (e.g. `stripe.key`).
 */
const CONFIG_SECRET_FRAGMENTS = ['pass', 'key'] as const
const REDACTED = '[REDACTED]'

/** Masks keys containing a config-only secret fragment; `value` is already sanitized by core. */
function redactConfigKeys(value: unknown, key = ''): unknown {
  const normalized = key.toLowerCase().replaceAll('-', '').replaceAll('_', '')
  if (key !== '' && CONFIG_SECRET_FRAGMENTS.some((fragment) => normalized.includes(fragment))) return REDACTED
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => redactConfigKeys(item))
  const out: Record<string, unknown> = Object.create(null)
  for (const [childKey, childValue] of Object.entries(value)) out[childKey] = redactConfigKeys(childValue, childKey)
  return out
}

/**
 * Core's redaction (credential keys at any depth, URL passwords), then config-only key fragments.
 * A value read by path is wrapped under its key first, so core sees `token` in `auth.token`.
 */
function redactConfig(value: unknown, key?: string): unknown {
  if (key === undefined || key === '') return redactConfigKeys(redact(value))
  const wrapped = redactConfigKeys(redact({ [key]: value })) as Record<string, unknown>
  return wrapped[key]
}

export const configShowCommand = defineCommand('config:show', {
  description: 'Display application configuration with sensitive keys redacted',
  args: [
    {
      name: 'path',
      description: 'Dotted configuration path to display (e.g. app.name)',
      required: false,
    },
  ],
  async run({ app, output, flags, args }) {
    const instance = await app()
    const pathArg = typeof args.path === 'string' ? args.path : undefined

    let data: unknown
    if (pathArg) {
      // The last path segment is the key that decides redaction (`database.password` → `password`).
      data = redactConfig(instance.config.raw(pathArg), pathArg.split('.').at(-1))
    } else {
      data = redactConfig(instance.config.all())
    }

    if (flags.json) {
      output.result(data)
      return 0
    }

    output.line(JSON.stringify(data, null, 2))
    return 0
  },
})
