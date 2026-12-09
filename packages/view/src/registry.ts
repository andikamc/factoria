import { FactoriaError, TRACING_CHANNELS, traceAsync } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { ViewContext, ViewEngine, ViewHelpers, ViewRegistry, ViewRenderContext } from './contracts.ts'

/** Creates an engine registry. The first engine registered becomes the active one unless `use()` picks another. */
export function createViewRegistry(initial?: string): ViewRegistry {
  const engines = new Map<string, ViewEngine>()
  const helpers: ViewHelpers = {}
  let active = initial

  const registry: ViewRegistry = {
    helpers,
    register(name, engine) {
      engines.set(name, engine)
      active ??= name
    },
    use(name) {
      if (!engines.has(name)) throw notRegistered(name, engines)
      active = name
    },
    has: (name) => engines.has(name),
    get(name) {
      const wanted = name ?? active
      if (wanted === undefined) {
        throw new FactoriaError('FCT_E109', 'No view engine is registered. Install a plugin such as @factoria-js/template or @factoria-js/vue after view().')
      }
      const engine = engines.get(wanted)
      if (engine === undefined) throw notRegistered(wanted, engines)
      return engine
    },
    get active() {
      return active
    },
  }
  return registry
}

function notRegistered(name: string, engines: ReadonlyMap<string, ViewEngine>): FactoriaError {
  const known = [...engines.keys()].join(', ') || 'none'
  return new FactoriaError('FCT_E109', `View engine "${name}" is not registered (registered: ${known}).`)
}

/** `name#fragment` goes to the engine's `renderFragment`; any other name is a whole view. */
function renderView(engine: ViewEngine, name: string, data: Record<string, unknown>, ctx: ViewRenderContext): Promise<string> {
  const hash = name.indexOf('#')
  if (hash === -1) return engine.render(name, data, ctx)
  if (engine.renderFragment === undefined) {
    throw new FactoriaError('FCT_E109', `"${name}" renders a fragment, but the active view engine has no fragments. Use an engine such as @factoria-js/template.`)
  }
  return engine.renderFragment(name.slice(0, hash), name.slice(hash + 1), data, ctx)
}

/**
 * The per-request `ctx.view`. Data is merged in this order, the last one winning: app helpers (`view({ helpers })`),
 * shared data (`share`), then the data given to `render`.
 */
export function createViewContext(registry: ViewRegistry, http: HttpContext, appHelpers: Readonly<Record<string, unknown>> = {}): ViewContext {
  const shared: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  return {
    shared,
    share(key, value) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new FactoriaError('FCT_E109', `view.share(): "${key}" is not allowed as a shared key.`)
      }
      shared[key] = value
    },
    async render(name, data = {}, init) {
      const engine = registry.get()
      const merged = { ...appHelpers, ...shared, ...data }
      const html = await traceAsync(TRACING_CHANNELS.viewRender, { name, engine: registry.active }, () => renderView(engine, name, merged, { http }))
      const headers = new Headers(init?.headers)
      if (!headers.has('content-type')) headers.set('content-type', 'text/html; charset=utf-8')
      return new Response(html, { ...init, headers })
    },
  }
}
