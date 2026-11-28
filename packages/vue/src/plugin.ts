import { definePlugin } from '@factoria-js/core'
import type { VueOptions } from './contracts.ts'
import { createVueEngine } from './engine.ts'

const vuePlugin = definePlugin<VueOptions>({
  name: '@factoria-js/vue',
  requires: { plugins: ['@factoria-js/view'] },
  boot({ container, config }) {
    const registry = container.make('view.registry')
    // `helpers.vite` is read at render time, so @factoria-js/vite may boot after this plugin.
    registry.register('vue', createVueEngine(config, registry.helpers))
  },
})

/**
 * The `@factoria-js/vue` plugin: registers the `vue` engine with `@factoria-js/view`. Pages render on the server with
 * `vue/server-renderer`; `.vue` files are compiled by Vite in the app, which passes the compiled components in.
 */
export function vue(options: VueOptions) {
  return vuePlugin(options)
}
