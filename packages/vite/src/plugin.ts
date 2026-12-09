import { join, resolve } from 'node:path'
import { FactoriaError, definePlugin } from '@factoria-js/core'
import type { ViewRegistry } from '@factoria-js/view'
import { serveAsset } from './assets.ts'
import type { ViteOptions } from './contracts.ts'
import { createVite } from './vite.ts'

const BUILD_DIR = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/

const vitePlugin = definePlugin<ViteOptions>({
  name: '@factoria-js/vite',
  requires: { plugins: ['@factoria-js/view'] },
  boot({ container, config, app, extend }) {
    const buildDir = (config.buildDir ?? 'build').replace(/^\/+|\/+$/g, '')
    if (!BUILD_DIR.test(buildDir)) {
      throw new FactoriaError('FCT_E011', `vite: buildDir "${buildDir}" must be a relative folder made of letters, digits, "-" and "_".`)
    }
    const publicDir = resolve(config.publicDir ?? join(app.rootDir, 'public'))
    const assets = createVite({
      local: app.env === 'local',
      devServerUrl: config.devServerUrl,
      hotFile: resolve(config.hotFile ?? join(publicDir, 'hot')),
      manifestFile: resolve(config.manifest ?? join(publicDir, buildDir, '.vite', 'manifest.json')),
      base: `/${buildDir}/`,
      outDir: join(publicDir, buildDir),
      ...(config.integrity === undefined ? {} : { integrity: config.integrity }),
    })

    const registry: ViewRegistry = container.make('view.registry')
    registry.helpers.vite = (entries, ctx) => assets.tags(entries, ctx)
    registry.helpers.assetVersion = () => assets.version()

    const assetsDir = join(publicDir, buildDir, 'assets')
    extend.router((router) => {
      router.get(`/${buildDir}/assets/*file`, (ctx) => serveAsset(assetsDir, (ctx.params as Readonly<Record<string, string | undefined>>)['file'] ?? ''))
    })
  },
})

/**
 * The `@factoria-js/vite` plugin. Gives `@vite(...)` in templates its tags and serves `<publicDir>/<buildDir>/assets/*`
 * with `Cache-Control: public, max-age=31536000, immutable`.
 *
 * In `local` with a dev server URL (or a `public/hot` file) the tags point at the dev server; otherwise they
 * come from the Vite manifest, and an entry missing from it is `FCT_E110`.
 */
export function vite(options: ViteOptions = {}) {
  return vitePlugin(options)
}
