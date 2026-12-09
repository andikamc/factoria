import { mkdirSync, writeFileSync } from '@factoria-js/support/fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FactoriaError } from '@factoria-js/core'
import type { RouteEntry, Router } from '@factoria-js/http'
import { defineCommand } from '../command.ts'

/** Where `route()` types are written, relative to the project root. */
const ROUTE_TYPES_FILE = join('.factoria', 'types', 'routes.d.ts')

type GenerateRouteTypes = (entries: readonly RouteEntry[]) => string

/**
 * Loads `generateRouteTypes` from the project's own `@factoria-js/http`, so the console package keeps
 * no runtime dependency on http and the output always matches the http version the app runs.
 */
async function loadGenerator(rootDir: string): Promise<GenerateRouteTypes> {
  const resolved = createRequire(join(rootDir, 'package.json')).resolve('@factoria-js/http')
  const http = (await import(pathToFileURL(resolved).href)) as { readonly generateRouteTypes?: GenerateRouteTypes }
  if (typeof http.generateRouteTypes !== 'function') {
    throw new FactoriaError('FCT_E061', 'The installed @factoria-js/http does not export generateRouteTypes().')
  }
  return http.generateRouteTypes
}

export const routeTypesCommand = defineCommand('route:types', {
  description: 'Generate .factoria/types/routes.d.ts so route() names and params are type-checked',
  async run({ app, output }) {
    const instance = await app()
    if (!instance.container.has('http.router')) {
      throw new FactoriaError('FCT_E061', 'No HTTP router is registered; add the http() plugin from @factoria-js/http to factoria.config.ts.')
    }
    const routes = instance.container.make<Router>('http.router' as never).list()
    const generate = await loadGenerator(instance.rootDir)

    const file = join(instance.rootDir, ROUTE_TYPES_FILE)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, generate(routes), 'utf8')

    const named = routes.filter((route) => route.name !== undefined).length
    output.result({ file, routes: named })
    output.success(`Wrote ${relative(process.cwd(), file) || file} (${named} named route${named === 1 ? '' : 's'}).`)
    return 0
  },
})
