/**
 * Destructive-command guard (1.2.0). Before a command that destroys data runs at an interactive terminal, the user
 * types the exact name of the target database; anything else stops it with FCT_E132 and nothing runs. Non-interactive
 * runs (no TTY, `CI=true`, `--no-interaction`/`-n`) skip the prompt; in production `--force` is required as well.
 */
import { FactoriaError } from '@factoria-js/core'
import type { AppContext } from '@factoria-js/core'
import type { CommandContext, CommandDefinition, FlagDefinition, FlagsShape, KernelOptions } from './contracts.ts'

/**
 * Built-in commands of other packages (`@factoria-js/database`, `@factoria-js/orm`) that destroy data, and when. A command's
 * own `destructive` setting wins. `migrate:fresh` and `migrate:reset` are listed for packages that register them.
 *
 * `model:prune` (`@factoria-js/orm`) is intentionally NOT listed: it deletes only the rows its configured prune rules
 * match, and it is meant to run unattended from the scheduler, where a prompt or a required `--force` would stop it.
 */
export const DESTRUCTIVE_COMMANDS: Readonly<Record<string, true | 'production'>> = {
  'db:wipe': true,
  'migrate:fresh': true,
  'migrate:reset': true,
  'db:seed': 'production',
  'migrate:rollback': 'production',
}

const FORCE: FlagDefinition<'boolean'> = { type: 'boolean', description: 'Run a destructive command in production (required there)' }
const NO_INTERACTION: FlagDefinition<'boolean'> = { type: 'boolean', short: 'n', description: 'Never prompt: for scripts and CI' }

/** True for `production` and `prod`, in any case and with surrounding spaces. */
export function isProduction(environment: string | undefined): boolean {
  const value = environment?.trim().toLowerCase()
  return value === 'production' || value === 'prod'
}

export function destructiveSetting(name: string, definition: CommandDefinition): boolean | 'production' {
  return definition.destructive ?? DESTRUCTIVE_COMMANDS[name] ?? false
}

/** The definition with `--force` and `--no-interaction` added when the command does not declare them already. */
export function withGuardFlags(definition: CommandDefinition): CommandDefinition {
  const flags: Record<string, FlagDefinition> = { ...definition.flags }
  flags.force ??= FORCE
  const shortTaken = Object.values(flags).some((flag) => flag.short === 'n')
  flags['no-interaction'] ??= shortTaken ? { type: 'boolean', description: NO_INTERACTION.description } : NO_INTERACTION
  return { ...definition, flags: flags as FlagsShape }
}

/** The structural slice of `@factoria-js/database` used here; the console has no runtime dependency on it. */
interface DatabaseLike {
  readonly name: string
  readonly dialect: { readonly name: string }
  rawQuery(sql: string): Promise<{ readonly rows: readonly Readonly<Record<string, unknown>>[] }>
  connection(name: string): DatabaseLike
}

/** What the engine calls the current database; SQLite has no name, so its connection name is used. */
const CURRENT_DATABASE: Readonly<Record<string, string>> = {
  mysql: 'select database() as name',
  postgres: 'select current_database() as name',
  mssql: 'select db_name() as name',
  oracle: "select sys_context('USERENV', 'DB_NAME') as name from dual",
}

/** The database behind `--connection` (or the default connection): the engine's own name for it. */
async function defaultTarget(context: CommandContext, app: AppContext): Promise<string> {
  if (!app.container.has('db' as never)) {
    throw new FactoriaError('FCT_E132', 'This destructive command has no database to confirm against: register the database() plugin or set confirmTarget.', { expose: true })
  }
  const manager = app.container.make('db' as never) as DatabaseLike
  const requested = context.flags.connection
  const db = typeof requested === 'string' && requested !== '' ? manager.connection(requested) : manager
  const sql = CURRENT_DATABASE[db.dialect.name]
  if (sql === undefined) return db.name
  const name = (await db.rawQuery(sql)).rows[0]?.name
  return typeof name === 'string' && name !== '' ? name : db.name
}

async function readAnswer(prompt: NonNullable<KernelOptions['prompt']>, question: string): Promise<string> {
  const readline = await import('node:readline/promises')
  const reader = readline.createInterface({ input: prompt.input, output: prompt.output, terminal: false })
  try {
    // An input that closes before an answer (Ctrl+D) counts as an empty answer.
    const closed = new Promise<string>((resolve) => reader.once('close', () => resolve('')))
    return (await Promise.race([reader.question(question), closed])).trim()
  } finally {
    reader.close()
  }
}

/**
 * Runs before a destructive command. Throws FCT_E132 when it must not run; returns normally when it may.
 * `app` is the booted app (booted here only when needed: production detection and the default target).
 */
export async function guardDestructive(
  name: string,
  definition: CommandDefinition,
  context: CommandContext,
  prompt: NonNullable<KernelOptions['prompt']>,
): Promise<void> {
  const setting = destructiveSetting(name, definition)
  if (setting === false) return
  const env = context.env
  const flags = context.flags as Readonly<Record<string, unknown>>
  let app: AppContext | undefined
  const needApp = async (): Promise<AppContext> => (app ??= await context.app())
  // APP_ENV in the environment decides without booting; otherwise the booted app's env does (a command outside a
  // project, with no app to boot, is not production). Normalised, so `Production`, ` production ` and `prod` count.
  const raw = env.APP_ENV ?? (await needApp().then((booted) => booted.env, () => undefined))
  const production = isProduction(raw)
  if (setting === 'production' && !production) return
  if (production && flags.force !== true) {
    throw new FactoriaError('FCT_E132', `"${name}" is destructive and APP_ENV is production: pass --force to run it.`, { expose: true, meta: { command: name } })
  }
  const interactive = prompt.input.isTTY === true && env.CI !== 'true' && env.CI !== '1' && flags['no-interaction'] !== true
  if (!interactive) return
  const target = definition.confirmTarget !== undefined ? await definition.confirmTarget(context) : await defaultTarget(context, await needApp())
  const answer = await readAnswer(prompt, `"${name}" destroys data in the database "${target}". Type the database name to continue: `)
  if (answer !== target) {
    throw new FactoriaError('FCT_E132', answer === '' ? `"${name}" was not confirmed: nothing was changed.` : `"${name}" was not confirmed: "${answer}" is not "${target}". Nothing was changed.`, {
      expose: true,
      meta: { command: name, target },
    })
  }
}
