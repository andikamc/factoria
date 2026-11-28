import { definePlugin } from '@factoria-js/core'
import type { I18nConfig } from './contracts.ts'
import { createI18nManager } from './manager.ts'

const i18nPlugin = definePlugin<I18nConfig>({
  name: '@factoria-js/i18n',
  register({ container, config }) {
    container.singleton('i18n', () => createI18nManager(config))
  },
  boot({ container, extend }) {
    // Evaluated once per request, lazily: `ctx.locale` costs nothing on routes that never read it.
    extend.context('locale', (ctx) => container.make('i18n').negotiate(ctx.headers.get('accept-language')))
    extend.context('i18n', (ctx) => container.make('i18n').for(container.make('i18n').negotiate(ctx.headers.get('accept-language'))))
  },
})

/** The `@factoria-js/i18n` plugin: binds `'i18n'`, and adds `ctx.locale` and `ctx.i18n` to every request. */
export function i18n(config: I18nConfig) {
  return i18nPlugin(config)
}
