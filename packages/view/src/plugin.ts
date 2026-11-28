import { definePlugin } from '@factoria-js/core'
import type { StandardSchemaV1 } from '@factoria-js/core'
import type { ViewContext, ViewRegistry } from './contracts.ts'
import { createViewContext, createViewRegistry } from './registry.ts'

/** The names `ViewHelpers` reserves for the built-in services (`@vite`, `@csrf`, `@formTrap`, asset version). */
const RESERVED_HELPERS: readonly string[] = ['vite', 'csrfToken', 'assetVersion', 'formTrap']

declare module '@factoria-js/core' {
  interface HttpContext {
    view: ViewContext
  }
  interface ContainerBindings {
    'view.registry': ViewRegistry
  }
}

export interface ViewOptions {
  /** Name of the engine to use; default is the first engine registered. */
  readonly engine?: string
  /**
   * Values available to every template render, e.g. `{ money: (cents: number) => ... }` for `@money(price)`.
   * Shared data and the data of a `render()` call override them. A name that `ViewHelpers` reserves for a
   * built-in service (`vite`, `csrfToken`, `assetVersion`, `formTrap`) is refused at setup (FCT_E024).
   */
  readonly helpers?: Readonly<Record<string, unknown>>
}

/**
 * Config schema: core runs it before `register` and turns a failure into FCT_E024 (invalid plugin config), so a reserved
 * helper name is refused with that code. A plain throw inside `register` would surface as FCT_E025 instead.
 */
const viewOptionsSchema: StandardSchemaV1<ViewOptions> = {
  '~standard': {
    version: 1,
    vendor: '@factoria-js/view',
    validate(value) {
      const options = (value ?? {}) as ViewOptions
      const reserved = Object.keys(options.helpers ?? {}).filter((name) => RESERVED_HELPERS.includes(name))
      if (reserved.length > 0) {
        return { issues: reserved.map((name) => ({ message: `helpers.${name} is reserved for a built-in view helper`, path: ['helpers', name] })) }
      }
      return { value: options }
    },
  },
}

const viewPlugin = definePlugin<ViewOptions>({
  name: '@factoria-js/view',
  config: viewOptionsSchema,
  register({ container, config }) {
    container.singleton('view.registry', () => createViewRegistry(config.engine))
  },
  boot({ container, extend, config }) {
    extend.context('view', (ctx) => createViewContext(container.make('view.registry'), ctx, config.helpers))
  },
})

/**
 * The `@factoria-js/view` plugin. Binds `'view.registry'` and adds the lazy `ctx.view`.
 * Engine plugins (`template()`, `vue()`) list it in `requires.plugins` and register themselves
 * with `container.make('view.registry').register(name, engine)`.
 */
export function view(options: ViewOptions = {}) {
  return viewPlugin(options)
}
