import { readdirSync, readFileSync } from '@factoria-js/support/fs'
import { join, resolve } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import { compileMessage, MessageSyntaxError } from './message.ts'
import type { DateStyle, I18nConfig, I18nManager, ListStyle, MessageCatalog, MessageValues, NestedCatalog, Translator } from './contracts.ts'
import { negotiateLocale } from './negotiate.ts'

const RTL_LANGUAGES = new Set(['ar', 'fa', 'he', 'ur', 'ps', 'sd', 'yi', 'dv', 'ug'])
const LOCALE_FILE = /^([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)\.json$/

/** Flattens nested catalogs to dotted keys. Non-string leaves are ignored. */
function flatten(source: NestedCatalog | MessageCatalog, prefix = '', into: Record<string, string> = {}): Record<string, string> {
  for (const [key, value] of Object.entries(source)) {
    const name = prefix === '' ? key : `${prefix}.${key}`
    if (typeof value === 'string') into[name] = value
    else if (typeof value === 'object' && value !== null) flatten(value, name, into)
  }
  return into
}

function readCatalogs(directory: string): Map<string, Record<string, string>> {
  const catalogs = new Map<string, Record<string, string>>()
  let files: string[]
  try {
    files = readdirSync(directory)
  } catch {
    return catalogs // no lang directory is fine: messages may come from config
  }
  for (const file of files) {
    const match = LOCALE_FILE.exec(file)
    if (match?.[1] === undefined) continue
    const parsed: unknown = JSON.parse(readFileSync(join(directory, file), 'utf8'))
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) catalogs.set(match[1], flatten(parsed as NestedCatalog))
  }
  return catalogs
}

const toDate = (value: Date | number | string): Date => (value instanceof Date ? value : new Date(value))

const STYLE: Readonly<Record<DateStyle, Intl.DateTimeFormatOptions['dateStyle']>> = { short: 'short', medium: 'medium', long: 'long', full: 'full' }

const UNITS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 86_400_000],
  ['month', 30 * 86_400_000],
  ['week', 7 * 86_400_000],
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1_000],
]

export function createI18nManager(config: I18nConfig): I18nManager {
  const defaultLocale = config.defaultLocale
  const fallbackLocale = config.fallbackLocale ?? defaultLocale
  const catalogs = readCatalogs(resolve(config.langDir ?? 'lang'))
  for (const [locale, messages] of Object.entries(config.messages ?? {})) {
    catalogs.set(locale, { ...catalogs.get(locale), ...flatten(messages) })
  }
  const locales = [...new Set([defaultLocale, fallbackLocale, ...(config.locales ?? []), ...catalogs.keys()])]
  const compiled = new Map<string, (values: Record<string, unknown>) => string>()
  const translators = new Map<string, Translator>()

  const catalogFor = (locale: string): Record<string, string> | undefined => {
    const lower = locale.toLowerCase()
    for (const [name, messages] of catalogs) if (name.toLowerCase() === lower) return messages
    const language = lower.split('-')[0]
    for (const [name, messages] of catalogs) if (name.toLowerCase() === language) return messages
    return undefined
  }

  /** The message for `key` in `locale` (or its language), then in the fallback locale. */
  function lookup(locale: string, key: string): { source: string; locale: string } | undefined {
    for (const candidate of [locale, fallbackLocale]) {
      const catalog = catalogFor(candidate)
      if (catalog !== undefined && Object.hasOwn(catalog, key)) return { source: catalog[key] as string, locale: candidate }
    }
    return undefined
  }

  function build(locale: string): Translator {
    const language = locale.split('-')[0]?.toLowerCase() ?? locale
    const bidiIsolation = RTL_LANGUAGES.has(language) ? 'default' : 'none'
    const tz = config.timeZone === undefined ? {} : { timeZone: config.timeZone }

    const translate = (key: string, values: MessageValues = {}): string => {
      const found = lookup(locale, key)
      if (found === undefined) {
        if (config.strict === true) {
          throw new FactoriaError('FCT_E111', `Missing translation: "${key}" for locale ${locale}.`, { meta: { key, locale, fallbackLocale } })
        }
        return key
      }
      // Plural rules follow the locale the text is written for, which is the catalog's, not the request's.
      const cacheKey = `${found.locale}\0${locale}\0${key}`
      let message = compiled.get(cacheKey)
      if (message === undefined) {
        try {
          message = compileMessage(found.source, { locale: found.locale === locale ? locale : found.locale, bidiIsolation })
        } catch (cause) {
          if (!(cause instanceof MessageSyntaxError)) throw cause
          throw new FactoriaError('FCT_E111', `Invalid message syntax for "${key}" in ${found.locale}.`, { meta: { key, locale: found.locale }, cause })
        }
        compiled.set(cacheKey, message)
      }
      return message(values)
    }

    return {
      locale,
      t: translate,
      has: (key) => lookup(locale, key) !== undefined,
      money: (amount, currency) => new Intl.NumberFormat(locale, { style: 'currency', currency }).format(amount),
      number: (value, options) => new Intl.NumberFormat(locale, options).format(value),
      date: (value, style = 'medium') => new Intl.DateTimeFormat(locale, { dateStyle: STYLE[style], ...tz }).format(toDate(value)),
      dateTime: (value, style = 'medium') => new Intl.DateTimeFormat(locale, { dateStyle: STYLE[style], timeStyle: style === 'full' || style === 'long' ? 'long' : 'short', ...tz }).format(toDate(value)),
      list: (items, type: ListStyle = 'conjunction') => new Intl.ListFormat(locale, { style: 'long', type }).format(items),
      relative(value, now = Date.now()) {
        const difference = toDate(value).getTime() - toDate(now).getTime()
        const formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
        for (const [unit, size] of UNITS) {
          if (Math.abs(difference) >= size || unit === 'second') return formatter.format(Math.trunc(difference / size), unit)
        }
        return formatter.format(0, 'second')
      },
    }
  }

  return {
    locales,
    defaultLocale,
    negotiate: (header) => negotiateLocale(header, locales, defaultLocale),
    for(locale = defaultLocale) {
      let valid = locale
      try {
        Intl.getCanonicalLocales(locale)
      } catch {
        valid = defaultLocale
      }
      let translator = translators.get(valid)
      if (translator === undefined) {
        translator = build(valid)
        translators.set(valid, translator)
      }
      return translator
    },
  }
}

/** Typed helper for `i18n({ ... })` config. */
export function defineI18nConfig<const C extends I18nConfig>(config: C): C {
  return config
}
