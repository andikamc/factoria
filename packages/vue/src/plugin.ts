import { definePlugin } from '@factoria/core'
import type { VueOptions } from './contracts.ts'
import { createVueEngine } from './engine.ts'

const vuePlugin = definePlugin<VueOptions>({
  name: '@factoria/vue',
  requires: { plugins: ['@factoria/view'] },
  boot({ container, config }) {
    const registry = container.make('view.registry')
    // `helpers.vite` is read at render time, so @factoria/vite may boot after this plugin.
    registry.register('vue', createVueEngine(config, registry.helpers))
  },
})

/**
 * The `@factoria/vue` plugin: registers the `vue` engine with `@factoria/view`. Pages render on the server with
 * `vue/server-renderer`; `.vue` files are compiled by Vite in the app, which passes the compiled components in.
 */
export function vue(options: VueOptions) {
  return vuePlugin(options)
}
