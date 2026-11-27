import type { Recipe } from '../contracts.ts'
import { defineRecipe } from './define.ts'

/**
 * Recipes for first-party packages, keyed by package name and short alias. They live here rather
 * than in each package so `fct add` works before the package is installed (the recipe says what
 * to install). Third-party packages ship their own `./recipe` export instead.
 */
const http = defineRecipe({
  package: '@factoria/http',
  imports: [{ names: ['http'], from: '@factoria/http' }],
  plugins: ['http()'],
  files: [
    {
      path: 'bin/server.ts',
      content: `import { fileURLToPath } from 'node:url'
import { createApp } from '@factoria/core'
import { createHttpServer } from '@factoria/http'
import config from '../factoria.config.ts'

// Boots the app from factoria.config.ts and serves HTTP until SIGTERM/SIGINT.
const app = createApp({ ...config, rootDir: fileURLToPath(new URL('..', import.meta.url)) })
await app.run()
const server = await createHttpServer(app)
const address = await server.listen()
app.logger.info({ port: address.port }, 'HTTP server listening')
app.handleSignals({ exit: true })
`,
    },
  ],
  env: [{ key: 'PORT', example: '3333', comment: 'HTTP port for @factoria/http (default 3333).' }],
  nextSteps: [
    'Add routes with http({ routes: [defineRoutes((router) => router.get(\'/\', () => \'ok\'))] }) in factoria.config.ts.',
    'Run `fct serve --watch` to start the server.',
    'Run `fct route:list` to see the routes.',
  ],
})

const validator = defineRecipe({
  package: '@factoria/validator',
  nextSteps: ["Import { schema } from '@factoria/validator' and pass schemas as route `body`, `query` or `params`."],
})

const testing = defineRecipe({
  package: '@factoria/testing',
  dependencies: [],
  devDependencies: ['@factoria/testing'],
  nextSteps: ["Write tests with createTestApp() from '@factoria/testing' and run them with `node --test`."],
})

const BUILTIN: ReadonlyMap<string, Recipe> = new Map([
  ['@factoria/http', http],
  ['http', http],
  ['@factoria/validator', validator],
  ['validator', validator],
  ['@factoria/testing', testing],
  ['testing', testing],
])

/** The built-in recipe for a package name or alias (`http` → `@factoria/http`). */
export function builtinRecipe(name: string): Recipe | undefined {
  return BUILTIN.get(name)
}

/** Every built-in recipe once, for `fct add --help`. */
export function builtinRecipes(): readonly Recipe[] {
  return [...new Set(BUILTIN.values())]
}
