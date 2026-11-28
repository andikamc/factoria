/**
 * Public API of `@factoria-js/i18n`: `Intl` formatting for the request locale and
 * MessageFormat 2 translations from `lang/<locale>.json`.
 */
export type * from './contracts.ts'
export { createI18nManager, defineI18nConfig } from './manager.ts'
export { compileMessage, MessageSyntaxError } from './message.ts'
export { negotiateLocale, parseAcceptLanguage } from './negotiate.ts'
export { i18n } from './plugin.ts'
