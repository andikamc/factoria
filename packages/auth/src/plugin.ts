import { FactoriaError, definePlugin } from '@factoria-js/core'
import type { AuthOptions, TokenGuard } from './contracts.ts'
import { authenticate } from './middleware.ts'
import { authOf } from './errors.ts'
import { writeAuthScaffold } from './make-auth.ts'
import { AUTH_USER_FLAGS, runAuthUser } from './auth-user-command.ts'
import {
  AUTH_TOKEN_CREATE_FLAGS,
  AUTH_TOKEN_PRUNE_FLAGS,
  AUTH_TOKEN_REVOKE_ARGS,
  AUTH_TOKEN_REVOKE_FLAGS,
  isTokenGuard,
  runAuthTokenCreate,
  runAuthTokenPrune,
  runAuthTokenRevoke,
} from './auth-token-command.ts'

const authPlugin = definePlugin<AuthOptions>({
  name: '@factoria-js/auth',
  boot({ container, extend, config, hooks }) {
    if (!Object.hasOwn(config.guards, config.default)) {
      throw new FactoriaError('FCT_E093', `auth: default guard "${config.default}" is not in guards (${Object.keys(config.guards).join(', ')}).`)
    }
    container.instance('auth.guards', Object.freeze({ default: config.default, guards: Object.freeze({ ...config.guards }) }))
    if (config.users !== undefined) container.instance('auth.users', config.users)
    for (const [name, guard] of Object.entries(config.guards)) {
      guard.attach?.({ database: () => container.make('db'), hooks })
      // `use: ['auth:api']` picks a guard for one route; plain `auth` is the default guard.
      extend.middleware(`auth:${name}`, authenticate(guard, name))
      if (name === config.default) extend.middleware('auth', authenticate(guard, name))
    }
    extend.context('auth', (ctx) => authOf(ctx))

    // `fct make:auth`: writes forms, routes and a migration into the app.
    const makeAuth = {
      kind: 'command' as const,
      name: 'make:auth',
      description: 'Write password sign-in and reset forms, routes and a users migration',
      definition: {
        description: 'Write password sign-in and reset forms, routes and a users migration',
        async run(context: { app(): Promise<{ readonly rootDir: string }>; readonly output: { success(text: string): void; error(text: string): void; result(data: unknown): void } }) {
          const app = await context.app()
          try {
            const written = writeAuthScaffold(app.rootDir)
            for (const path of written) context.output.success(`Created ${path}`)
            context.output.result({ written })
            return 0
          } catch (error) {
            context.output.error(error instanceof Error ? error.message : String(error))
            return 1
          }
        },
      },
    }
    extend.command(makeAuth)

    // `fct auth:user`: creates a user through `auth({ users })`. The password is never a flag.
    const authUser = {
      kind: 'command' as const,
      name: 'auth:user',
      description: 'Create a user through auth({ users }); the password comes from stdin or a hidden prompt',
      definition: {
        description: 'Create a user through auth({ users }); the password comes from stdin (--password-stdin) or a hidden prompt',
        flags: AUTH_USER_FLAGS,
        async run(context: Parameters<typeof runAuthUser>[0]) {
          return runAuthUser(context, process.stdin, process.stdout)
        },
      },
    }
    extend.command(authUser)

    const tokenGuardEntries = Object.entries(config.guards).filter((entry): entry is [string, TokenGuard] => isTokenGuard(entry[1]))
    if (config.tokenGuard !== undefined) {
      const selected = Object.hasOwn(config.guards, config.tokenGuard) ? config.guards[config.tokenGuard] : undefined
      if (selected === undefined || !isTokenGuard(selected)) {
        throw new FactoriaError('FCT_E024', `auth: tokenGuard "${config.tokenGuard}" must be a tokenGuard in guards (${Object.keys(config.guards).join(', ')}).`)
      }
    }
    if (tokenGuardEntries.length > 0) {
      const tokenGuards = Object.fromEntries(tokenGuardEntries)
      const defaultTokenGuard = config.tokenGuard ?? (Object.hasOwn(tokenGuards, config.default) ? config.default : tokenGuardEntries[0]![0])

      const authTokenCreate = {
        kind: 'command' as const,
        name: 'auth:token:create',
        description: 'Create an API token and print the plain token once on stdout',
        definition: {
          description: 'Create an API token and print the plain token once on stdout',
          flags: AUTH_TOKEN_CREATE_FLAGS,
          async run(context: Parameters<typeof runAuthTokenCreate>[0]) {
            return runAuthTokenCreate(context, tokenGuards, defaultTokenGuard)
          },
        },
      }
      extend.command(authTokenCreate)

      const authTokenRevoke = {
        kind: 'command' as const,
        name: 'auth:token:revoke',
        description: 'Revoke an API token by id',
        definition: {
          description: 'Revoke an API token by id',
          args: AUTH_TOKEN_REVOKE_ARGS,
          flags: AUTH_TOKEN_REVOKE_FLAGS,
          async run(context: Parameters<typeof runAuthTokenRevoke>[0]) {
            return runAuthTokenRevoke(context, tokenGuards, defaultTokenGuard)
          },
        },
      }
      extend.command(authTokenRevoke)

      const authTokenPrune = {
        kind: 'command' as const,
        name: 'auth:token:prune',
        description: 'Delete expired API tokens',
        definition: {
          description: 'Delete expired API tokens',
          flags: AUTH_TOKEN_PRUNE_FLAGS,
          async run(context: Parameters<typeof runAuthTokenPrune>[0]) {
            return runAuthTokenPrune(context, tokenGuards, defaultTokenGuard)
          },
        },
      }
      extend.command(authTokenPrune)
    }
  },
})

/**
 * The `@factoria-js/auth` plugin. Registers the named middleware `auth` (the default guard) and `auth:<guard>`
 * for each guard, plus the lazy `ctx.auth`. The session and OIDC guards need the `@factoria-js/session` plugin
 * and its middleware before `auth` (`use: ['session', 'auth']`); without it they fail with FCT_E090.
 * A token-only API does not need the session plugin.
 *
 * ```ts
 * auth({ guards: { web: sessionGuard({ provider }), api: tokenGuard({ provider }) }, default: 'web' })
 * ```
 */
export function auth(options: AuthOptions) {
  if (options.tokenGuard !== undefined) {
    const selected = Object.hasOwn(options.guards, options.tokenGuard) ? options.guards[options.tokenGuard] : undefined
    if (selected === undefined || !isTokenGuard(selected)) {
      throw new FactoriaError(
        'FCT_E024',
        `auth: tokenGuard "${options.tokenGuard}" must be a tokenGuard in guards (${Object.keys(options.guards).join(', ')}).`,
      )
    }
  }
  return authPlugin(options)
}
