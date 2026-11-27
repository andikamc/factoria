import { defineConfig } from '@factoria/core'
import { database, sqlite } from '@factoria/database'
import { health } from '@factoria/health'
import { http } from '@factoria/http'
import { orm } from '@factoria/orm'
// OIDC sign-in: add `@factoria/auth` (see its README) and uncomment the auth() entry below.
// import { auth } from '@factoria/auth'

// Configuration is read from the environment at run time, never baked into `fct build` output.
export default defineConfig({
  name: "api-starter",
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
    orm(),
    health(),
    // auth({ /* issuer, clientId, … — see the @factoria/auth documentation */ }),
  ],
})
