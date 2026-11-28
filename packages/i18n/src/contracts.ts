/**
 * Public contracts of `@factoria-js/i18n`.
 */

export type DateStyle = 'short' | 'medium' | 'long' | 'full'
export type ListStyle = 'conjunction' | 'disjunction' | 'unit'
export type MessageValues = Readonly<Record<string, unknown>>
export type MessageCatalog = Readonly<Record<string, string>>

export interface I18nConfig {
  /** Locale used when the request names none we support. */
  readonly defaultLocale: string
  /** Catalog consulted when the requested locale lacks a key. Default: `defaultLocale`. */
  readonly fallbackLocale?: string
  /**
   * Locales the app serves. Default: `defaultLocale`, `fallbackLocale`, every `lang/<locale>.json`
   * file and every key of `messages`.
   */
  readonly locales?: readonly string[]
  /** Directory of `<locale>.json` catalogs, relative to the working directory. Default `lang`. */
  readonly langDir?: string
  /** Catalogs given in code. They win over files with the same locale and key. */
  readonly messages?: Readonly<Record<string, MessageCatalog | NestedCatalog>>
  /** Throw FCT_E111 for a key missing from the locale and the fallback (instead of returning the key). */
  readonly strict?: boolean
  /** Time zone for `date()`. Default: the process zone. */
  readonly timeZone?: string
}

/** A catalog file may nest keys: `{ "cart": { "items": "…" } }` is the key `cart.items`. */
export interface NestedCatalog {
  readonly [key: string]: string | NestedCatalog
}

/** Everything that depends on one locale. */
export interface Translator {
  /** The BCP 47 tag this translator formats with, e.g. `id-ID`. */
  readonly locale: string
  /** Translates `key` as MessageFormat 2 with `values`. */
  t(key: string, values?: MessageValues): string
  /** `money(1250001, 'IDR')` → `Rp 1.250.001` in `id-ID`. */
  money(amount: number | bigint, currency: string): string
  number(value: number | bigint, options?: Intl.NumberFormatOptions): string
  /** `date(value, 'long')`. `value` is a Date, epoch milliseconds or an ISO string. */
  date(value: Date | number | string, style?: DateStyle): string
  /** `date` and time. */
  dateTime(value: Date | number | string, style?: DateStyle): string
  /** `list(['a', 'b', 'c'])` → `a, b, and c` (en) / `a, b, dan c` (id). */
  list(items: readonly string[], type?: ListStyle): string
  /** "3 days ago" / "in 2 hours", choosing the largest fitting unit. `now` is for tests. */
  relative(value: Date | number | string, now?: Date | number): string
  /** True when `key` has a message in this locale or the fallback. */
  has(key: string): boolean
}

export interface I18nManager {
  /** The locales the app serves, in the order they were configured. */
  readonly locales: readonly string[]
  readonly defaultLocale: string
  /** A translator for `locale` (any BCP 47 tag; unsupported ones format with the default locale's catalog). */
  for(locale?: string): Translator
  /** Picks the best supported locale for an `Accept-Language` header; the default when nothing fits. */
  negotiate(acceptLanguage: string | null | undefined): string
}

declare module '@factoria-js/core' {
  interface ContainerBindings {
    i18n: I18nManager
  }
  interface HttpContext {
    /** The negotiated locale of this request, from `Accept-Language` (set by the i18n plugin). */
    readonly locale: string
    /** A translator for {@link HttpContext.locale}. */
    readonly i18n: Translator
  }
}
