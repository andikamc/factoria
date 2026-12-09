import type { Encrypter } from '@factoria-js/core'
import { randomToken } from '@factoria-js/support/crypto'
import type { FormTrap, FormTrapFields, FormTrapOptions, FormTrapReason } from './contracts.ts'

/** Bound as additional authenticated data, so no other encrypted APP_KEY payload passes as a render time. */
const PURPOSE = 'form-trap.time'
const SUFFIX_LENGTH = 12

/** Escapes text for an HTML attribute value. */
function attr(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** A trap field counts as untouched when it is empty; a repeated field (`a=&a=`) must be empty every time. */
function isEmpty(value: unknown): boolean {
  return value === '' || (Array.isArray(value) && value.every((item) => item === ''))
}

/** Fills in defaults and refuses options that would make every form fail or no form be checked. */
function resolveOptions(options: FormTrapOptions) {
  const fieldName = options.fieldName ?? 'website_url'
  const timeFieldName = options.timeFieldName ?? 'form_trap_time'
  const minSeconds = options.minSeconds ?? 1
  const name = /^[A-Za-z_][A-Za-z0-9_-]*$/
  if (!name.test(fieldName)) throw new TypeError(`formTrap: fieldName "${fieldName}" must be letters, digits, _ or - and not start with a digit`)
  if (!name.test(timeFieldName)) throw new TypeError(`formTrap: timeFieldName "${timeFieldName}" must be letters, digits, _ or - and not start with a digit`)
  if (fieldName === timeFieldName) throw new TypeError('formTrap: fieldName and timeFieldName must differ')
  if (!Number.isFinite(minSeconds) || minSeconds < 0) throw new TypeError(`formTrap: minSeconds must be a non-negative number, got ${String(minSeconds)}`)
  return { fieldName, randomize: options.randomizeFieldName ?? true, timeFieldName, minMs: minSeconds * 1000 }
}

/**
 * The form trap service. `encrypter` is the app's APP_KEY encrypter (`container.make(EncrypterToken)`):
 * the render time is encrypted, so a bot can neither read it nor post an old one with a forged value.
 */
export function createFormTrap(encrypter: Encrypter, options: FormTrapOptions = {}): FormTrap {
  const { fieldName, randomize, timeFieldName, minMs } = resolveOptions(options)

  const fields = (): FormTrapFields => ({
    fieldName: randomize ? `${fieldName}_${randomToken(9, 'base64url')}` : fieldName,
    timeFieldName,
    time: encrypter.encrypt(String(Date.now()), PURPOSE),
  })

  const html = (): string => {
    const f = fields()
    // `hidden` keeps it out of sight without inline CSS; aria-hidden and tabindex keep it from screen readers and Tab.
    return (
      `<div hidden aria-hidden="true">` +
      `<input type="text" name="${attr(f.fieldName)}" value="" autocomplete="off" tabindex="-1">` +
      `<input type="hidden" name="${attr(f.timeFieldName)}" value="${attr(f.time)}">` +
      `</div>`
    )
  }

  const check = (input: Readonly<Record<string, unknown>>): FormTrapReason | undefined => {
    // The randomized name is unknown here, so any field that starts with the base name and the suffix shape counts.
    const prefix = `${fieldName}_`
    const trapKeys = Object.keys(input).filter((key) => key === fieldName || (randomize && key.startsWith(prefix) && key.length === prefix.length + SUFFIX_LENGTH))
    if (trapKeys.length === 0) return 'trap-missing'
    if (!trapKeys.every((key) => isEmpty(input[key]))) return 'trap-filled'
    if (minMs === 0) return undefined
    const time = input[timeFieldName]
    if (typeof time !== 'string' || time === '') return 'time-missing'
    let renderedAt: number
    try {
      renderedAt = Number(encrypter.decrypt(time, PURPOSE))
    } catch {
      return 'time-invalid'
    }
    if (!Number.isFinite(renderedAt)) return 'time-invalid'
    return Date.now() - renderedAt < minMs ? 'too-fast' : undefined
  }

  return { fields, html, check }
}
