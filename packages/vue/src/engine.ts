import { FactoriaError } from '@factoria-js/core'
import type { ViewEngine, ViewHelpers } from '@factoria-js/view'
import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import type { VueEngineOptions, VuePageState } from './contracts.ts'
import { STATE_ELEMENT_ID, serializeState } from './state.ts'

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const escapeText = (value: string): string => value.replace(/[&<>"']/g, (char) => ESCAPES[char]!)

/** Element ids end up in an attribute: keep them to a safe alphabet. */
const ID = /^[A-Za-z][\w:.-]*$/

/**
 * The Vue engine: `render(name, props)` renders the page component `name` on the server with
 * `createSSRApp` + `renderToString` and wraps it in an HTML shell with the serialized state and the client
 * entry. In the browser, `createSSRApp(component, props).mount('#app')` hydrates the markup.
 */
export function createVueEngine(options: VueEngineOptions, helpers: ViewHelpers = {}): ViewEngine {
  const id = options.id ?? 'app'
  if (!ID.test(id)) throw new FactoriaError('FCT_E109', `vue: the root element id "${id}" is not valid.`)

  return {
    async render(name, data) {
      if (!Object.hasOwn(options.components, name)) {
        throw new FactoriaError('FCT_E109', `Vue page component "${name}" is not registered (registered: ${Object.keys(options.components).join(', ') || 'none'}).`)
      }
      const component = options.components[name]!
      const props = { ...data }
      let markup: string
      try {
        markup = await renderToString(createSSRApp(component, props))
      } catch (error) {
        throw new FactoriaError('FCT_E109', `Vue page "${name}" failed to render: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }

      const state: VuePageState = { component: name, props }
      let entry = ''
      if (options.entry !== undefined) {
        if (helpers.vite === undefined) throw new FactoriaError('FCT_E109', 'vue: "entry" needs @factoria-js/vite to be installed.')
        entry = await helpers.vite([options.entry])
      }
      return [
        '<!doctype html>',
        '<html>',
        '<head>',
        '<meta charset="utf-8">',
        options.title === undefined ? '' : `<title>${escapeText(options.title)}</title>`,
        options.head ?? '',
        '</head>',
        '<body>',
        `<div id="${id}">${markup}</div>`,
        `<script type="application/json" id="${STATE_ELEMENT_ID}">${serializeState(state)}</script>`,
        entry,
        '</body>',
        '</html>',
        '',
      ]
        .filter((line) => line !== '')
        .join('\n')
    },
  }
}
