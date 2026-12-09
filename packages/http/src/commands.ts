import type { AppContext } from '@factoria-js/core'
import { randomToken } from '@factoria-js/support/crypto'
import type { ServerConfig } from './contracts.ts'
import { clearMaintenanceState, defaultMaintenanceFile, writeMaintenanceState } from './maintenance.ts'
import type { MaintenanceState } from './maintenance.ts'

interface FlagLike {
  readonly type: 'string' | 'boolean' | 'number'
  readonly description: string
  readonly default?: string | boolean | number
}

interface HttpCommandContext {
  readonly flags: Readonly<Record<string, unknown>>
  readonly output: {
    line(text?: string): void
    success(text: string): void
    warn(text: string): void
    error(text: string): void
  }
  app(): Promise<AppContext>
}

/** A CLI command in the shape `@factoria-js/console` accepts; declared structurally so http does not import the console. */
export interface HttpCommand {
  readonly kind: 'command'
  readonly name: string
  readonly description: string
  readonly definition: {
    readonly description: string
    readonly flags?: Readonly<Record<string, FlagLike>>
    run(context: HttpCommandContext): Promise<number>
  }
}

/** The file path the maintenance commands write, from the app's `http.config` binding or the default location. */
function maintenanceFileOf(app: AppContext, config: ServerConfig | undefined): string {
  return config?.maintenance?.file ?? defaultMaintenanceFile(app.rootDir)
}

/** Splits a comma-separated `--allow` value into trimmed, non-empty addresses. */
function parseAllow(value: unknown): readonly string[] {
  if (typeof value !== 'string') return []
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
}

/**
 * The `fct down` and `fct up` commands. `down` writes the state file the running app reads, so every
 * request gets 503 FCT_E146 until `up` removes it. `down` prints the bypass secret when none was given.
 */
export function createMaintenanceCommands(readConfig: (app: AppContext) => ServerConfig | undefined): readonly HttpCommand[] {
  const down: HttpCommand = {
    kind: 'command',
    name: 'down',
    description: 'Put the application into maintenance mode',
    definition: {
      description: 'Answers 503 (FCT_E146) to every request until `fct up`. Allowed IPs, health paths and the bypass secret still get through.',
      flags: {
        secret: { type: 'string', description: 'Bypass secret: visiting /<secret> sets the bypass cookie. Generated when omitted.' },
        allow: { type: 'string', description: 'Comma-separated IP addresses that still get through' },
        retry: { type: 'number', description: 'Seconds to send in Retry-After' },
        message: { type: 'string', description: 'Message for the 503 body' },
      },
      async run(context) {
        const app = await context.app()
        const file = maintenanceFileOf(app, readConfig(app))
        const secret = typeof context.flags.secret === 'string' && context.flags.secret !== '' ? context.flags.secret : randomToken(18, 'base64url')
        const state: MaintenanceState = {
          secret,
          allowIps: parseAllow(context.flags.allow),
          ...(typeof context.flags.retry === 'number' ? { retry: context.flags.retry } : {}),
          ...(typeof context.flags.message === 'string' ? { message: context.flags.message } : {}),
        }
        await writeMaintenanceState(file, state)
        context.output.success('The application is down for maintenance.')
        context.output.line(`Bypass: visit /${secret} in a browser to get through (sets an HttpOnly cookie).`)
        context.output.line(`State file: ${file}`)
        return 0
      },
    },
  }
  const up: HttpCommand = {
    kind: 'command',
    name: 'up',
    description: 'Bring the application out of maintenance mode',
    definition: {
      description: 'Removes the maintenance state file. Requests are served again within about a second.',
      async run(context) {
        const app = await context.app()
        const file = maintenanceFileOf(app, readConfig(app))
        await clearMaintenanceState(file)
        context.output.success('The application is up.')
        return 0
      },
    },
  }
  return [down, up]
}
