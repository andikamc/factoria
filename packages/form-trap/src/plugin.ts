import { definePlugin, EncrypterToken } from '@factoria-js/core'
import type { FormTrap, FormTrapOptions } from './contracts.ts'
import { formTrapMiddleware } from './middleware.ts'
import { createFormTrap } from './trap.ts'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    formTrap: FormTrap
  }
}

const formTrapPlugin = definePlugin<FormTrapOptions>({
  name: '@factoria-js/form-trap',
  register({ container, config }) {
    container.singleton('formTrap', () => createFormTrap(container.make(EncrypterToken), config))
  },
  boot({ container, extend, config, logger }) {
    const trap = container.make('formTrap')
    extend.middleware('formTrap', formTrapMiddleware(trap, { logger, ...config }))
    // `@formTrap` in templates when @factoria-js/view is in the app; typed here so this package needs no view dependency.
    if ((container.has as (key: string) => boolean)('view.registry')) {
      const registry = (container.make as (key: string) => { helpers: { formTrap?: () => string } })('view.registry')
      registry.helpers.formTrap = () => trap.html()
    }
  },
})

/**
 * The `@factoria-js/form-trap` plugin: spam protection for HTML forms, inspired by spatie/laravel-honeypot.
 * Binds `formTrap` (the service), registers the named middleware `formTrap` (use it with
 * `use: ['formTrap']`) and the `@formTrap` template directive. Invalid options throw right here.
 */
export function formTrap(options: FormTrapOptions = {}) {
  // Fails fast on bad options; the real service is made in register() with the app's encrypter.
  createFormTrap({ encrypt: () => '', decrypt: () => '', decryptBytes: () => new Uint8Array() }, options)
  return formTrapPlugin(options)
}
