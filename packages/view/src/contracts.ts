/**
 * Contracts of `@factoria-js/view`. Engines (template, Vue, ...) implement
 * {@link ViewEngine}; handlers use {@link ViewContext} through `ctx.view`.
 */
import type { HttpContext } from '@factoria-js/core'

/** Per-request context handed to an engine so it can read request state (CSRF token, cookies). */
export interface ViewRenderContext {
  readonly http?: HttpContext
}

/** A pluggable view engine. */
export interface ViewEngine {
  render(name: string, data: Record<string, unknown>, ctx?: ViewRenderContext): Promise<string>
  /**
   * Renders one fragment of a view: `ctx.view.render('users.index#rows', data)` calls it with `users.index` and `rows`.
   * Leave it out when the engine has no fragments; the render is then `FCT_E109`.
   */
  renderFragment?(name: string, fragment: string, data: Record<string, unknown>, ctx?: ViewRenderContext): Promise<string>
}

/**
 * Services other packages contribute and engines consume, so that `@factoria-js/template` does not depend on
 * `@factoria-js/vite` or `@factoria-js/security`. Each plugin sets its own entry when it boots.
 */
export interface ViewHelpers {
  /** Tags for Vite entries (`@vite(...)`): set by `@factoria-js/vite`. The render context carries the request's CSP nonce. */
  vite?: (entries: readonly string[], ctx?: ViewRenderContext) => string | Promise<string>
  /** The CSRF token of the request (`@csrf`): set by `@factoria-js/template` when `@factoria-js/security` is installed. */
  csrfToken?: (ctx: HttpContext) => string
  /** The asset version (a hash of the Vite manifest, `''` in development): set by `@factoria-js/vite`. */
  assetVersion?: () => string | Promise<string>
  /** The hidden spam-trap fields of a form (`@formTrap`): set by `@factoria-js/form-trap`. */
  formTrap?: () => string
}

/** Registry holding the available engines and which one is active. */
export interface ViewRegistry {
  register(name: string, engine: ViewEngine): void
  use(name: string): void
  has(name: string): boolean
  /** The named engine, or the active one. Throws `FCT_E109` when none is registered. */
  get(name?: string): ViewEngine
  readonly active: string | undefined
  readonly helpers: ViewHelpers
}

/** Per-request view API exposed as `ctx.view`. */
export interface ViewContext {
  render(name: string, data?: Record<string, unknown>, init?: ResponseInit): Promise<Response>
  share(key: string, value: unknown): void
  readonly shared: Readonly<Record<string, unknown>>
}

/**
 * What the `@inertia` directive of a template reads from the `$inertia` variable. `@factoria-js/inertia`
 * passes it when it renders the root view.
 */
export interface InertiaRoot {
  /** The page object, serialized into `data-page`. */
  readonly page: unknown
  /** Id of the root element. Default `app`. */
  readonly id?: string
  /** Server-rendered markup placed inside the root element. */
  readonly body?: string
  /** Server-rendered `<head>` markup, printed by `@inertiaHead`. */
  readonly head?: string
}
