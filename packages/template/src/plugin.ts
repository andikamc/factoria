import { join, resolve } from 'node:path'
import { definePlugin } from '@factoria-js/core'
import { createTemplateEngine } from './engine.ts'

export interface TemplateOptions {
  /** Directory with the `.tpl.html` files. Default `<rootDir>/resources/views`. */
  readonly viewsDir?: string
  /** Directory for the compiled modules. Default `<rootDir>/storage/views`. */
  readonly cacheDir?: string
  /** Sub-directory of `viewsDir` with `<x-…>` components. Default `components`. */
  readonly componentsDir?: string
  /** Recompile templates when their source changes. Default: on when the app environment is `local`. */
  readonly watch?: boolean
  /** Precompiled views manifest. Default outside watch mode: `<rootDir>/dist/views/manifest.json` (used only if the file exists). */
  readonly manifestPath?: string
}

const templatePlugin = definePlugin<TemplateOptions>({
  name: '@factoria-js/template',
  requires: { plugins: ['@factoria-js/view'] },
  async boot({ container, config, app }) {
    const registry = container.make('view.registry')
    // `@csrf` works when the optional peer @factoria-js/security is installed.
    try {
      const security = (await import('@factoria-js/security')) as { csrfToken: (ctx: never) => string }
      registry.helpers.csrfToken = security.csrfToken as never
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw error
    }
    const watch = config.watch ?? app.env === 'local'
    // Production uses the precompiled manifest when it was built; without it the engine compiles viewsDir as before.
    const manifestPath = config.manifestPath ?? (watch ? undefined : join(app.rootDir, 'dist', 'views', 'manifest.json'))
    registry.register(
      'template',
      createTemplateEngine({
        viewsDir: resolve(config.viewsDir ?? join(app.rootDir, 'resources', 'views')),
        cacheDir: resolve(config.cacheDir ?? join(app.rootDir, 'storage', 'views')),
        ...(config.componentsDir === undefined ? {} : { componentsDir: config.componentsDir }),
        watch,
        ...(manifestPath === undefined ? {} : { manifestPath }),
        helpers: registry.helpers,
      }),
    )
  },
})

/**
 * The `@factoria-js/template` plugin: registers the `template` engine with `@factoria-js/view`. Templates are
 * `<viewsDir>/<name>.tpl.html` (`users.index` → `users/index.tpl.html`) and are compiled to ES modules
 * in `cacheDir`; nothing is evaluated from strings.
 */
export function template(options: TemplateOptions = {}) {
  return templatePlugin(options)
}
