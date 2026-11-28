import { createApp, isFactoriaError, traceAsync } from '@factoria-js/core'
import type { AppContext, Application, CommandLike, Lazy } from '@factoria-js/core'
import { parseArgv } from './args.ts'
import { aboutCommand } from './commands/about.ts'
import { addCommand } from './commands/add.ts'
import { agentsInstallCommand } from './commands/agents-install.ts'
import { buildCommand } from './commands/build.ts'
import { checkCommand } from './commands/check.ts'
import { configShowCommand } from './commands/config-show.ts'
import { docsCommand, docsMcpCommand, setDocsCommandSource } from './commands/docs.ts'
import { doctorCommand } from './commands/doctor.ts'
import { envCheckCommand } from './commands/env-check.ts'
import { envExampleCommand } from './commands/env-example.ts'
import { explainCommand } from './commands/explain.ts'
import { hooksInstallCommand } from './commands/hooks-install.ts'
import {
  makeBackfillCommand,
  makeCommandCommand,
  makeControllerCommand,
  makeMiddlewareCommand,
  makeProviderCommand,
  makeTestCommand,
} from './commands/make-generators.ts'
import { makePluginCommand } from './commands/make-plugin.ts'
import { newCommand } from './commands/new.ts'
import { pluginListCommand } from './commands/plugin-list.ts'
import { replCommand } from './commands/repl.ts'
import { routeListCommand } from './commands/route-list.ts'
import { routeTypesCommand } from './commands/route-types.ts'
import { serveCommand } from './commands/serve.ts'
import { startCommand } from './commands/start.ts'
import { upgradeCommand } from './commands/upgrade.ts'
import type {
  Command,
  CommandDefinition,
  Kernel,
  KernelOptions,
  Output,
} from './contracts.ts'
import { destructiveSetting, guardDestructive, withGuardFlags } from './destructive.ts'
import { createOutput } from './output.ts'
import { loadProject } from './project.ts'

async function resolveLazy<T>(lazy: Lazy<T>): Promise<T> {
  let val = typeof lazy === 'function' ? await (lazy as () => Promise<unknown>)() : lazy
  if (val && typeof val === 'object' && 'default' in val) {
    val = (val as { default: unknown }).default
  }
  return val as T
}

const BUILT_IN_COMMANDS: readonly Command[] = [
  aboutCommand,
  addCommand,
  agentsInstallCommand,
  buildCommand,
  checkCommand,
  configShowCommand,
  docsCommand,
  docsMcpCommand,
  doctorCommand,
  envCheckCommand,
  envExampleCommand,
  explainCommand,
  hooksInstallCommand,
  makeBackfillCommand,
  makeCommandCommand,
  makeControllerCommand,
  makeMiddlewareCommand,
  makePluginCommand,
  makeProviderCommand,
  makeTestCommand,
  newCommand,
  pluginListCommand,
  replCommand,
  routeListCommand,
  routeTypesCommand,
  serveCommand,
  startCommand,
  upgradeCommand,
]

// `fct docs` searches the built-in commands; plugin commands would need the project booted on every search.
setDocsCommandSource(() => BUILT_IN_COMMANDS)

function printGeneralHelp(commands: readonly Command[], output: Output): void {
  if (output.json) {
    output.result({
      commands: commands
        .filter((c) => !c.definition.hidden)
        .map((c) => ({
          name: c.name,
          description: c.definition.description,
        })),
    })
    return
  }

  output.line('Factoria CLI (fct)')
  output.line()
  output.line('Usage:')
  output.line('  fct <command> [arguments] [flags]')
  output.line()
  output.line('Global Flags:')
  output.line('  --help, -h    Show help for a command')
  output.line('  --json        Output as JSON')
  output.line('  --no-color    Disable color output')
  output.line()
  output.line('Available Commands:')

  const visible = commands.filter((c) => !c.definition.hidden)
  const maxLen = visible.reduce((max, c) => Math.max(max, c.name.length), 0)

  for (const cmd of visible) {
    output.line(`  ${cmd.name.padEnd(maxLen + 2)}${cmd.definition.description}`)
  }
}

function printCommandHelp(command: Command, output: Output): void {
  const def = command.definition
  output.line(`Description:`)
  output.line(`  ${def.description}`)
  output.line()

  let usage = `fct ${command.name}`
  if (def.args && def.args.length > 0) {
    for (const a of def.args) {
      if (a.variadic) {
        usage += a.required ? ` <${a.name}...>` : ` [${a.name}...]`
      } else {
        usage += a.required ? ` <${a.name}>` : ` [${a.name}]`
      }
    }
  }
  usage += ' [flags]'
  output.line('Usage:')
  output.line(`  ${usage}`)
  output.line()

  if (def.args && def.args.length > 0) {
    output.line('Arguments:')
    const maxLen = def.args.reduce((max, a) => Math.max(max, a.name.length), 0)
    for (const a of def.args) {
      const req = a.required ? ' (required)' : ''
      output.line(`  ${a.name.padEnd(maxLen + 2)}${a.description}${req}`)
    }
    output.line()
  }

  output.line('Flags:')
  const flagsList: { flag: string; desc: string }[] = []
  if (def.flags) {
    for (const [name, flagDef] of Object.entries(def.flags)) {
      const short = flagDef.short ? `-${flagDef.short}, ` : ''
      flagsList.push({
        flag: `${short}--${name}`,
        desc: flagDef.description,
      })
    }
  }
  flagsList.push({ flag: '-h, --help', desc: 'Show help for this command' })
  flagsList.push({ flag: '--json', desc: 'Output as JSON' })
  flagsList.push({ flag: '--no-color', desc: 'Disable color output' })

  const maxFlagLen = flagsList.reduce((max, f) => Math.max(max, f.flag.length), 0)
  for (const f of flagsList) {
    output.line(`  ${f.flag.padEnd(maxFlagLen + 2)}${f.desc}`)
  }
}

/**
 * Creates a new Factoria CLI kernel.
 */
export function createKernel(options: KernelOptions = {}): Kernel {
  const registeredLazy: Lazy<Command>[] = []

  /** Registers and boots the project's app. Callers own the result and must shut it down. */
  async function bootProject(): Promise<Application> {
    const project = await loadProject({
      cwd: options.cwd,
      loadConfig: options.loadConfig,
    })
    const app = createApp({
      ...project.config,
      rootDir: project.rootDir,
      ...(options.env ? { processEnv: options.env } : {}),
    })
    await app.register()
    await app.boot()
    return app
  }

  /**
   * Built-in, registered and (when `app` is given) plugin commands. Plugin commands need a booted
   * app, so they are only listed when the caller already has one.
   */
  async function collectCommands(app?: AppContext): Promise<Command[]> {
    const map = new Map<string, Command>()
    for (const cmd of BUILT_IN_COMMANDS) {
      map.set(cmd.name, cmd)
    }

    for (const lazy of registeredLazy) {
      const cmd = await resolveLazy(lazy)
      map.set(cmd.name, cmd)
    }

    if (app !== undefined) {
      const extensionCommands = app.extensions.get('command')
      for (const entry of extensionCommands) {
        const raw = await resolveLazy(entry.args[0])
        if ('definition' in raw && typeof (raw as Command).definition?.run === 'function') {
          map.set(raw.name, raw as Command)
        } else {
          const cmdLike = raw as CommandLike
          const wrapped: Command = {
            kind: 'command',
            name: cmdLike.name,
            description: cmdLike.description,
            definition: {
              description: cmdLike.description,
              run() {},
            },
          }
          map.set(wrapped.name, wrapped)
        }
      }
    }

    return Array.from(map.values()).toSorted((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * Boots the project to list plugin commands, then shuts it down. A missing project (FCT_E062)
   * is normal outside a Factoria app; any other load failure is reported as a warning so
   * `fct --help` still lists the built-in commands.
   */
  async function collectWithProject(output?: Output): Promise<Command[]> {
    let app: Application | undefined
    try {
      app = await bootProject()
    } catch (error) {
      if (!(isFactoriaError(error) && error.code === 'FCT_E062')) {
        const message = error instanceof Error ? error.message : String(error)
        output?.warn(`Plugin commands are not listed: the project failed to load (${message}).`)
      }
    }
    try {
      return await collectCommands(app)
    } finally {
      await app?.shutdown('fct commands listed')
    }
  }

  return {
    register(command: Lazy<Command>): void {
      registeredLazy.push(command)
    },

    async commands(): Promise<readonly Command[]> {
      return collectWithProject()
    },

    async run(argv: readonly string[]): Promise<number> {
      const isJson = argv.includes('--json')
      const isNoColor = argv.includes('--no-color')
      const output = createOutput({
        json: isJson,
        color: isNoColor ? false : undefined,
        stdout: options.stdout,
        stderr: options.stderr,
        env: options.env,
      })

      const commandIdx = argv.findIndex((arg) => !arg.startsWith('-'))
      const commandName = commandIdx === -1 ? undefined : argv[commandIdx]!
      const wantsHelp = argv.includes('--help') || argv.includes('-h')
      if (commandName === undefined || (wantsHelp && !BUILT_IN_COMMANDS.some((c) => c.name === commandName))) {
        printGeneralHelp(await collectWithProject(output), output)
        output.flush()
        return 0
      }

      const commandArgv = argv.filter((_, idx) => idx !== commandIdx)

      // The single app for this run: booted at most once, shut down in the `finally` below.
      let appPromise: Promise<Application> | undefined
      const ensureApp = (): Promise<Application> => (appPromise ??= bootProject())

      // Built-in and registered commands need no app; only plugin commands boot the project here.
      let command = (await collectCommands()).find((c) => c.name === commandName)
      if (command === undefined) {
        try {
          command = (await collectCommands(await ensureApp())).find((c) => c.name === commandName)
        } catch (error) {
          if (!(isFactoriaError(error) && error.code === 'FCT_E062')) {
            await appPromise?.then((app) => app.shutdown('fct failed'), () => undefined)
            return reportError(error, output)
          }
        }
      }

      if (!command) {
        await appPromise?.then((app) => app.shutdown('fct unknown command'), () => undefined)
        output.error(`FCT_E060: Unknown command "${commandName}".`)
        output.error('Hint: Run `fct --help` for the list of commands.')
        output.error('Hint: Run `fct explain FCT_E060` for details.')
        if (output.json) {
          output.result({
            error: {
              code: 'FCT_E060',
              message: `Unknown command "${commandName}".`,
            },
          })
        }
        output.flush()
        return 1
      }

      // Destructive commands get --force and --no-interaction even when their package did not declare them.
      const destructive = destructiveSetting(command.name, command.definition as CommandDefinition) !== false
      if (destructive) command = { ...command, definition: withGuardFlags(command.definition as CommandDefinition) }

      let parsed: ReturnType<typeof parseArgv>
      try {
        parsed = parseArgv(command.definition as CommandDefinition, commandArgv)
      } catch (error) {
        await appPromise?.then((app) => app.shutdown('fct invalid arguments'), () => undefined)
        return reportError(error, output)
      }

      if (parsed.flags.help) {
        await appPromise?.then((app) => app.shutdown('fct help'), () => undefined)
        printCommandHelp(command, output)
        output.flush()
        return 0
      }

      const running = command
      let bootedApp: AppContext | undefined
      let beforeEmitted: Promise<AppContext> | undefined
      const getApp = (): Promise<AppContext> =>
        (beforeEmitted ??= ensureApp().then(async (app) => {
          bootedApp = app
          await app.hooks.emit('command:before', { name: running.name, argv })
          return app
        }))

      let exitCode = 0
      try {
        const result = await traceAsync(
          'factoria:command.run',
          { name: command.name, argv },
          async () => {
            const context = {
              args: parsed.args,
              flags: parsed.flags,
              argv,
              output,
              cwd: options.cwd ?? process.cwd(),
              app: getApp,
              confirm: options.confirm ?? confirmFromStdin,
              env: options.env ?? process.env,
            }
            // Before anything runs: a destructive command must be confirmed (typed database name) or forced.
            if (destructive) await guardDestructive(running.name, running.definition as CommandDefinition, context, options.prompt ?? { input: process.stdin, output: process.stderr })
            return await running.definition.run(context)
          },
        )
        exitCode = typeof result === 'number' ? result : 0
        if (bootedApp) {
          await bootedApp.hooks.emit('command:after', { name: running.name, argv }, exitCode)
        }
        output.flush()
        return exitCode
      } catch (error) {
        exitCode = 1
        if (bootedApp) {
          try {
            await bootedApp.hooks.emit('command:after', { name: running.name, argv }, exitCode)
          } catch {
            // ignore hook errors during command failure
          }
        }
        return reportError(error, output)
      } finally {
        // F8: the app booted for this run is always shut down, so pools and timers do not keep
        // the CLI process alive. The kernel never touches `process`; an unclean shutdown is a warning.
        const app = await appPromise?.catch(() => undefined)
        if (app !== undefined) {
          const result = await app.shutdown(`fct ${running.name} finished`)
          if (result.exitCode !== 0) {
            output.warn(`Shutdown did not finish cleanly (timed out: ${result.timedOut.join(', ') || 'none'}).`)
          }
        }
      }
    },
  }
}

/**
 * Default prompt: one line from stdin, `y`/`yes` means yes. Without a TTY (CI, pipes, agents) the
 * answer is no, so nothing is changed unless the caller passes `--yes`.
 */
async function confirmFromStdin(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false
  const readline = await import('node:readline/promises')
  const prompt = readline.createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = (await prompt.question(`${question} [y/N] `)).trim().toLowerCase()
    return answer === 'y' || answer === 'yes'
  } finally {
    prompt.close()
  }
}

/** Prints a command error (FactoriaError with an explain hint, or a plain error) and returns exit code 1. */
function reportError(error: unknown, output: Output & { flush(): void }): number {
  if (isFactoriaError(error)) {
    output.error(`${error.code}: ${error.message}`)
    output.error(`Hint: Run \`fct explain ${error.code}\` for details.`)
    if (output.json) {
      output.result({ error: { code: error.code, message: error.message } })
    }
  } else {
    const msg = error instanceof Error ? error.message : String(error)
    output.error(msg)
    if (output.json) {
      output.result({ error: { code: 'ERROR', message: msg } })
    }
  }
  output.flush()
  return 1
}
