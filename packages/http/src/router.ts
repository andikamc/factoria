import { FactoriaError } from '@factoria-js/core'
import type {
  Controller,
  ControllerOptions,
  GroupOptions,
  GroupPluginRef,
  Handler,
  HttpMethod,
  MiddlewareRef,
  RouteBuilder,
  RouteDefinition,
  RouteEntry,
  RouteFile,
  RouteOptions,
  RouteSchemas,
  Router,
} from './contracts.ts'
import { compareSpecificity, compilePattern, joinPatterns } from './pattern.ts'
import { buildUrl } from './url.ts'
import type { CompiledPattern } from './pattern.ts'

/** A route after mounting: full pattern, merged middleware and plugins. The kernel serves these. */
export interface MountedRoute {
  readonly entry: RouteEntry
  readonly method: HttpMethod
  readonly compiled: CompiledPattern
  readonly options: RouteOptions
  readonly handler: Handler<string, RouteSchemas>
  /** Group, then controller, then route middleware, in execution order. */
  readonly middleware: readonly MiddlewareRef[]
  /** Route-scoped plugins enabled by the enclosing groups. */
  readonly plugins: ReadonlySet<string>
}

interface Scope {
  readonly prefix: string
  readonly use: readonly MiddlewareRef[]
  readonly plugins: readonly string[]
  readonly as: string
  /** Options the groups around the route set; a route's own options win over them. */
  readonly defaults: Pick<GroupOptions, InheritableGroupOption>
}

type InheritableGroupOption = (typeof INHERITABLE_GROUP_OPTIONS)[number]

interface RouterState {
  readonly mounted: MountedRoute[]
}

const VALID_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const INHERITABLE_GROUP_OPTIONS = ['timeout', 'timeoutMode', 'bodyLimit', 'deprecated', 'errorFormat', 'version'] as const

const states = new WeakMap<Router, RouterState>()

function describeMiddleware(ref: MiddlewareRef): string {
  return typeof ref === 'string' ? ref : ref.name === '' ? '<anonymous>' : ref.name
}

function pluginName(ref: GroupPluginRef): string {
  if (typeof ref === 'string') return ref
  return 'pluginName' in ref ? ref.pluginName : ref.name
}

/** The inheritable options a group sets; an unset one stays absent so the outer value still applies. */
function pickGroupDefaults(options: GroupOptions): Pick<GroupOptions, InheritableGroupOption> {
  return Object.fromEntries(
    INHERITABLE_GROUP_OPTIONS.filter((key) => options[key] !== undefined).map((key) => [key, options[key]]),
  )
}

function joinNames(...parts: readonly string[]): string {
  return parts.filter((part) => part !== '').join('.')
}

function buildRoute(method: HttpMethod, path: string, second: unknown, third: unknown): RouteDefinition {
  const withOptions = typeof second !== 'function'
  const handler = withOptions ? third : second
  const options = withOptions ? second : {}
  if (typeof method !== 'string' || !VALID_METHODS.has(method)) {
    throw new FactoriaError('FCT_E045', `Invalid HTTP method "${String(method)}". Expected one of GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS.`, { meta: { method } })
  }
  if (typeof path !== 'string') throw new FactoriaError('FCT_E045', `A route path must be a string, got ${typeof path}.`)
  if (typeof handler !== 'function') {
    throw new FactoriaError('FCT_E045', `Route ${method} ${path} needs a handler function.`, { meta: { method, path } })
  }
  if (typeof options !== 'object' || options === null) {
    throw new FactoriaError('FCT_E045', `Route ${method} ${path}: options must be an object.`, { meta: { method, path } })
  }
  const routeOptions = options as RouteOptions
  const routeMeta = routeOptions.meta
  if (routeMeta !== undefined && (typeof routeMeta !== 'object' || routeMeta === null || Array.isArray(routeMeta))) {
    throw new FactoriaError('FCT_E045', `Route ${method} ${path}: meta must be an object.`, { meta: { method, path } })
  }
  if (routeOptions.errorFormat !== undefined && typeof routeOptions.errorFormat !== 'function') {
    throw new FactoriaError('FCT_E045', `Route ${method} ${path}: errorFormat must be a function.`, { meta: { method, path } })
  }
  if (routeOptions.aliases !== undefined) {
    if (!Array.isArray(routeOptions.aliases)) {
      throw new FactoriaError('FCT_E045', `Route ${method} ${path}: aliases must be an array.`, { meta: { method, path } })
    }
    for (const alias of routeOptions.aliases) {
      const valid =
        typeof alias === 'string' ||
        (typeof alias === 'object' && alias !== null && !Array.isArray(alias) && typeof (alias as { path?: unknown }).path === 'string')
      if (!valid) {
        throw new FactoriaError('FCT_E045', `Route ${method} ${path}: each alias must be a path string or { path, deprecated? }.`, { meta: { method, path } })
      }
    }
  }
  return Object.freeze({ kind: 'route', method, path, options: routeOptions, handler: handler as Handler<string, RouteSchemas> })
}

function makeBuilder<M extends HttpMethod>(method: M): RouteBuilder<M> {
  return ((path: string, second: unknown, third?: unknown) => buildRoute(method, path, second, third)) as RouteBuilder<M>
}

/** Route builders. `delete` is a reserved word, so it is exported as `del` and as `routes.delete`. */
export const get = makeBuilder('GET')
export const post = makeBuilder('POST')
export const put = makeBuilder('PUT')
export const patch = makeBuilder('PATCH')
export const del = makeBuilder('DELETE')

/** All builders in one object: `routes.get(…)`, `routes.delete(…)`. */
export const routes = { get, post, put, patch, delete: del } as const

/**
 * Declares a controller. Routes are named `<name>.<key>` unless a route sets `name`.
 * Names, prefixes and routes are checked when the controller is mounted.
 */
export function defineController<const N extends string, const R extends Readonly<Record<string, RouteDefinition<any, any>>>>(
  name: N,
  options: ControllerOptions<R>,
): Controller<N, R> {
  if (typeof name !== 'string' || name === '') throw new FactoriaError('FCT_E046', 'A controller needs a non-empty name.')
  return Object.freeze({ kind: 'controller', name, prefix: options.prefix ?? '/', use: Object.freeze([...(options.use ?? [])]), routes: options.routes })
}

/** Declares a route file: `export default defineRoutes((router) => { router.get('/ping', () => 'pong') })`. */
export function defineRoutes(register: (router: Router) => void): RouteFile {
  return Object.freeze({ kind: 'routes', register })
}

function validateMounted(mounted: readonly MountedRoute[]): void {
  const names = new Map<string, MountedRoute>()
  const shapes = new Map<string, MountedRoute>()
  const versions = new Map<string, Set<string>>()
  for (const route of mounted) {
    const name = route.entry.name
    if (name !== undefined) {
      const other = names.get(name)
      if (other !== undefined) {
        throw new FactoriaError(
          'FCT_E046',
          `Duplicate route name "${name}": ${other.method} ${other.entry.pattern} and ${route.method} ${route.entry.pattern}.`,
          { meta: { name } },
        )
      }
      names.set(name, route)
    }
    const key = `${route.method} ${route.compiled.shape}`
    const other = shapes.get(key)
    const version = route.options.version
    if (version === undefined) {
      if (other !== undefined) {
        throw new FactoriaError(
          'FCT_E046',
          `Duplicate route ${route.method} ${route.entry.pattern}: it overlaps ${other.method} ${other.entry.pattern}.`,
          { meta: { method: route.method, pattern: route.entry.pattern } },
        )
      }
      shapes.set(key, route)
      continue
    }
    // Versioned routes may share a shape only with each other, and only under distinct versions.
    if (other !== undefined && other.options.version === undefined) {
      throw new FactoriaError(
        'FCT_E046',
        `Duplicate route ${route.method} ${route.entry.pattern}: version "${version}" overlaps the unversioned ${other.method} ${other.entry.pattern}.`,
        { meta: { method: route.method, pattern: route.entry.pattern, version } },
      )
    }
    const seen = versions.get(key) ?? new Set<string>()
    if (seen.has(version)) {
      throw new FactoriaError(
        'FCT_E046',
        `Duplicate route ${route.method} ${route.entry.pattern}: version "${version}" is already served by another route with this shape.`,
        { meta: { method: route.method, pattern: route.entry.pattern, version } },
      )
    }
    seen.add(version)
    versions.set(key, seen)
    shapes.set(key, route)
  }
}

function makeRouter(state: RouterState, scope: Scope): Router {
  const mount = (route: RouteDefinition<any, any>, naming: { readonly name: string | undefined; readonly prefix: string; readonly use: readonly MiddlewareRef[] }): void => {
    const compiled = compilePattern(joinPatterns(scope.prefix, naming.prefix, route.path))
    // A route's own option wins; an option it leaves unset (or sets to undefined) takes the group's value.
    const options: RouteOptions = { ...route.options }
    for (const key of INHERITABLE_GROUP_OPTIONS) {
      if (options[key] === undefined && scope.defaults[key] !== undefined) Object.assign(options, { [key]: scope.defaults[key] })
    }
    const middleware = [...scope.use, ...naming.use, ...(options.use ?? [])]
    const hasSchemas = {
      params: options.params !== undefined,
      query: options.query !== undefined,
      body: options.body !== undefined,
      response: options.response !== undefined,
    }
    const pushMounted = (
      entryName: string | undefined,
      targetCompiled: CompiledPattern,
      targetOptions: RouteOptions,
      isAlias: boolean,
    ): void => {
      state.mounted.push({
        entry: {
          name: entryName,
          method: route.method,
          pattern: targetCompiled.pattern,
          params: targetCompiled.params,
          middleware: middleware.map(describeMiddleware),
          plugins: [...scope.plugins],
          hasSchemas,
          ...(isAlias ? { alias: true } : {}),
        },
        method: route.method,
        compiled: targetCompiled,
        options: targetOptions,
        handler: route.handler,
        middleware,
        plugins: new Set(scope.plugins),
      })
    }
    pushMounted(naming.name, compiled, options, false)
    for (const alias of options.aliases ?? []) {
      const aliasPath = typeof alias === 'string' ? alias : alias.path
      const aliasDeprecated = typeof alias === 'string' ? options.deprecated : (alias.deprecated ?? options.deprecated)
      const aliasCompiled = compilePattern(joinPatterns(scope.prefix, naming.prefix, aliasPath))
      const aliasOptions: RouteOptions = {
        ...options,
        ...(aliasDeprecated === undefined ? {} : { deprecated: aliasDeprecated }),
      }
      pushMounted(undefined, aliasCompiled, aliasOptions, true)
    }
  }

  const shorthand = (method: HttpMethod) => (path: string, second: unknown, third?: unknown): void => {
    router.add(buildRoute(method, path, second, third))
  }

  const router: Router = {
    get: shorthand('GET'),
    post: shorthand('POST'),
    put: shorthand('PUT'),
    patch: shorthand('PATCH'),
    delete: shorthand('DELETE'),
    on(method: HttpMethod, path: string, second: unknown, third?: unknown): void {
      router.add(buildRoute(method, path, second, third))
    },
    add(route) {
      if (route === null || typeof route !== 'object' || route.kind !== 'route') {
        throw new FactoriaError('FCT_E045', 'router.add() needs a route built with get(), post(), put(), patch() or del().')
      }
      const name = route.options.name
      mount(route, { name: name === undefined ? undefined : joinNames(scope.as, name), prefix: '', use: [] })
    },
    controller(controller) {
      if (controller === null || typeof controller !== 'object' || controller.kind !== 'controller') {
        throw new FactoriaError('FCT_E045', 'router.controller() needs a controller built with defineController().')
      }
      for (const [key, route] of Object.entries(controller.routes)) {
        mount(route, { name: route.options.name ?? `${controller.name}.${key}`, prefix: controller.prefix, use: controller.use })
      }
    },
    group(options: GroupOptions, register) {
      if (options.errorFormat !== undefined && typeof options.errorFormat !== 'function') {
        throw new FactoriaError('FCT_E045', 'Group errorFormat must be a function.')
      }
      const child = makeRouter(state, {
        prefix: joinPatterns(scope.prefix, options.prefix ?? ''),
        use: [...scope.use, ...(options.use ?? [])],
        plugins: [...new Set([...scope.plugins, ...(options.plugins ?? []).map(pluginName)])],
        as: joinNames(scope.as, options.as ?? ''),
        defaults: { ...scope.defaults, ...pickGroupDefaults(options) },
      })
      register(child)
    },
    list() {
      validateMounted(state.mounted)
      return state.mounted.map((route) => route.entry)
    },
    url(name, params, options) {
      validateMounted(state.mounted)
      return buildUrl(state.mounted.map((route) => route.entry), name, params, options)
    },
  }
  states.set(router, state)
  return router
}

/** Creates an empty router. Patterns are compiled when a route is mounted (FCT_E045); `list()` checks duplicates (FCT_E046). */
export function createRouter(): Router {
  return makeRouter({ mounted: [] }, { prefix: '', use: [], plugins: [], as: '', defaults: {} })
}

/**
 * The routes of `router` sorted for matching (static before param before wildcard).
 * Validates duplicates first. Throws FCT_E049 for a router not created by `createRouter()`.
 */
export function mountedRoutes(router: Router): readonly MountedRoute[] {
  const state = states.get(router)
  if (state === undefined) throw new FactoriaError('FCT_E049', 'The router was not created by createRouter(); the kernel cannot read its routes.')
  validateMounted(state.mounted)
  return state.mounted.toSorted((a, b) => compareSpecificity(a.compiled, b.compiled))
}
