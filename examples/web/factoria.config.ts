import { defineConfig } from '@factoria-js/core'
import { database, sqlite } from '@factoria-js/database'
import { health } from '@factoria-js/health'
import { http } from '@factoria-js/http'
import { orm } from '@factoria-js/orm'
import { security } from '@factoria-js/security'
import { template } from '@factoria-js/template'
import { view } from '@factoria-js/view'
// OIDC sign-in: add `@factoria-js/auth` (see its README) and uncomment the auth() entry below.
// import { auth } from '@factoria-js/auth'

// Configuration is read from the environment at run time, never baked into `fct build` output.
export default defineConfig({
  name: "web-starter",
  plugins: [
    http({
      port: Number(process.env.PORT ?? 3000),
      routes: [() => import('./app/routes.ts')],
    }),
    // SQLite is the default engine; set DB_DATABASE to move the file.
    database({
      default: 'main',
      connections: { main: sqlite({ file: process.env.DB_DATABASE ?? 'storage/app.db' }) },
    }),
    // Models in app/models are found by `fct make:migration --diff`.
    orm(),
    health(),
    // Pages: resources/views/<name>.tpl.html, rendered with ctx.view.render('posts.index', data).
    view(),
    template(),
    // The `csrf` middleware for routes that change data. Set CSRF_SECRET in production so form tokens
    // survive a restart and work across instances.
    security({ csrf: { secret: process.env.CSRF_SECRET } }),
    // auth({ /* issuer, clientId, … — see the @factoria-js/auth documentation */ }),
  ],
})
