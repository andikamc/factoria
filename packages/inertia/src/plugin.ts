import { FactoriaError, definePlugin } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { InertiaRoot, ViewRegistry } from '@factoria-js/view'
import type { InertiaContext, InertiaOptions, InertiaPage, RenderOptions } from './contracts.ts'
import { partialOf, resolveProps, type ResolvedProps } from './props.ts'

declare module '@factoria-js/core' {
  interface HttpContext {
    inertia: InertiaContext
  }
}

const MUTATING = new Set(['PUT', 'PATCH', 'DELETE'])
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])

function isInertia(ctx: Pick<HttpContext, 'headers'>): boolean {
  return ctx.headers.get('x-inertia') === 'true'
}

function withVary(headers: Headers): void {
  const vary = headers.get('vary')
  if (vary === null) headers.set('vary', 'X-Inertia')
  else if (!/(^|,)\s*x-inertia\s*(,|$)/i.test(vary)) headers.set('vary', `${vary}, X-Inertia`)
}

/** The page object fields of merged props and scroll metadata; each is present only when used. */
function mergingFields(resolved: ResolvedProps): Partial<InertiaPage> {
  return {
    ...(resolved.mergeProps.length > 0 ? { mergeProps: resolved.mergeProps } : {}),
    ...(resolved.prependProps.length > 0 ? { prependProps: resolved.prependProps } : {}),
    ...(resolved.deepMergeProps.length > 0 ? { deepMergeProps: resolved.deepMergeProps } : {}),
    ...(resolved.matchPropsOn.length > 0 ? { matchPropsOn: resolved.matchPropsOn } : {}),
    ...(Object.keys(resolved.scrollProps).length > 0 ? { scrollProps: resolved.scrollProps } : {}),
  }
}

function createContext(options: InertiaOptions, registry: ViewRegistry, ctx: HttpContext): InertiaContext {
  const shared = Object.create(null) as Record<string, unknown>

  async function version(): Promise<string> {
    const configured = options.version
    if (configured !== undefined) return typeof configured === 'function' ? configured() : configured
    return (await registry.helpers.assetVersion?.()) ?? ''
  }

  function redirect(location: string, status?: 301 | 302 | 303 | 307 | 308): Response {
    // The kernel puts `response` (with the open-redirect check, FCT_E047) on every request context.
    const { response } = ctx as HttpContext & { readonly response: { redirect(location: string, status?: number): Response } }
    return response.redirect(location, status ?? (MUTATING.has(ctx.method) ? 303 : 302))
  }

  return {
    share(key, value) {
      if (FORBIDDEN.has(key)) throw new FactoriaError('FCT_E109', `inertia.share(): "${key}" is not allowed as a prop name.`)
      shared[key] = value
    },
    redirect,
    location(url) {
      if (!isInertia(ctx)) return redirect(url)
      return new Response(null, { status: 409, headers: { 'x-inertia-location': url, vary: 'X-Inertia' } })
    },
    async render(component, props = {}, renderOptions: RenderOptions = {}) {
      const current = await version()

      // A client with an outdated bundle must reload the whole page (GET only, as the protocol says).
      if (isInertia(ctx) && ctx.method === 'GET' && ctx.headers.get('x-inertia-version') !== current) {
        return new Response(null, { status: 409, headers: { 'x-inertia-location': ctx.url.href, vary: 'X-Inertia' } })
      }

      const partial = isInertia(ctx) ? partialOf(ctx.headers, component) : undefined
      const sharedByOptions = (await options.share?.(ctx)) ?? {}
      const resolved = await resolveProps({ ...sharedByOptions, ...shared, ...props }, partial)
      const hasDeferred = Object.keys(resolved.deferred).length > 0
      // `encryptHistory` is sent when it is on, or when a response sets it (so `false` can override a plugin default of `true`).
      const encrypt = renderOptions.encryptHistory ?? options.encryptHistory ?? false
      const page: InertiaPage = {
        component,
        props: resolved.props,
        url: ctx.url.pathname + ctx.url.search,
        version: current,
        ...(hasDeferred ? { deferredProps: resolved.deferred } : {}),
        ...(encrypt || renderOptions.encryptHistory !== undefined ? { encryptHistory: encrypt } : {}),
        ...(renderOptions.clearHistory === true ? { clearHistory: true } : {}),
        ...mergingFields(resolved),
      }

      if (isInertia(ctx)) {
        const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', 'x-inertia': 'true' })
        withVary(headers)
        return new Response(JSON.stringify(page), { headers })
      }

      const ssr = options.ssr === undefined ? undefined : await options.ssr(page)
      const root: InertiaRoot = { page, id: options.id ?? 'app', ...(ssr === undefined ? {} : { body: ssr.body, head: ssr.head }) }
      const html = await registry.get(options.engine ?? 'template').render(options.rootView ?? 'app', { page, $inertia: root }, { http: ctx })
      const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' })
      withVary(headers)
      return new Response(html, { headers })
    },
  }
}

const inertiaPlugin = definePlugin<InertiaOptions>({
  name: '@factoria-js/inertia',
  requires: { plugins: ['@factoria-js/view'] },
  boot({ container, extend, hooks, config }) {
    extend.context('inertia', (ctx) => createContext(config, container.make('view.registry'), ctx))
    // After PUT/PATCH/DELETE a 302 would make the browser repeat the verb on the target: Inertia needs 303.
    hooks.filter('http:response', (response, ctx) => {
      if (!isInertia(ctx) || !MUTATING.has(ctx.method) || response.status !== 302) return response
      return new Response(null, { status: 303, headers: response.headers })
    })
  },
})

/**
 * The `@factoria-js/inertia` plugin (Inertia protocol v2). Adds `ctx.inertia.render(component, props)`:
 * the root view (through the template engine) on the first visit, a JSON page object for `X-Inertia`
 * requests, `409` + `X-Inertia-Location` when the client's asset version is stale, partial reloads,
 * lazy/optional/deferred props, shared props and `303` redirects after PUT/PATCH/DELETE.
 */
export function inertia(options: InertiaOptions = {}) {
  return inertiaPlugin(options)
}
