import type { RouteEntry, Router } from '@factoria-js/http'
import { defineCommand } from '../command.ts'

export const routeListCommand = defineCommand('route:list', {
  description: 'List registered HTTP routes',
  async run({ app, output, flags }) {
    const instance = await app()

    let routes: readonly RouteEntry[] = []
    const hasRouter = instance.container.has('http.router')
    if (hasRouter) {
      const router = instance.container.make<Router>('http.router' as never)
      routes = router.list()
    }

    const data = routes.map((r) => ({
      method: r.method,
      pattern: r.pattern,
      name: r.name ?? null,
      middleware: r.middleware,
    }))

    if (flags.json) {
      output.result(data)
      return 0
    }

    if (!hasRouter) {
      output.line('No HTTP router registered (install and configure @factoria-js/http).')
      return 0
    }

    if (routes.length === 0) {
      output.line('No routes registered.')
      return 0
    }

    output.table(
      routes.map((r) => ({
        method: r.method,
        pattern: r.pattern,
        name: r.name ?? '-',
        middleware: r.middleware.join(', ') || '-',
      })),
      ['method', 'pattern', 'name', 'middleware'],
    )
    return 0
  },
})
