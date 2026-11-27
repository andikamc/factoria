import type { AppContext, CommandLike } from './contracts.ts'
import { FactoriaError } from './errors.ts'

/** Supported CLI flag value types. */
export type FlagType = 'string' | 'boolean' | 'number'

/** Definition of a single CLI flag on a command. */
export interface FlagDefinition<T extends FlagType = FlagType> {
  /** Value type parsed for this flag. */
  readonly type: T
  /** Short help text shown in `--help`. */
  readonly description: string
  /** Optional single-letter alias (without leading `-`). */
  readonly short?: string
  /** Default value used when the flag is omitted. */
  readonly default?: FlagValue<T>
  /** Collect repeated occurrences of the flag into an array. */
  readonly multiple?: boolean
}

/** Runtime value type corresponding to a {@link FlagType}. */
export type FlagValue<T extends FlagType> = T extends 'string' ? string : T extends 'boolean' ? boolean : number

/** Definition of a positional CLI argument on a command. */
export interface ArgDefinition {
  /** Argument name shown in usage and used to key `context.args`. */
  readonly name: string
  /** Short help text shown in `--help`. */
  readonly description: string
  /** Whether omitting the positional fails argument parsing. */
  readonly required?: boolean
  /** Collects the remaining positionals. Only the last argument may be variadic. */
  readonly variadic?: boolean
}

/** Map of flag names to their definitions. */
export type FlagsShape = Readonly<Record<string, FlagDefinition>>

/** Infers the typed `context.flags` object from a {@link FlagsShape}. */
export type InferFlags<F extends FlagsShape> = {
  readonly [K in keyof F]: F[K] extends FlagDefinition<infer T>
    ? F[K] extends { readonly multiple: true }
      ? FlagValue<T>[]
      : F[K] extends { readonly default: unknown }
        ? FlagValue<T>
        : FlagValue<T> | undefined
    : never
}

/** Global flags every command accepts. */
export interface GlobalFlags {
  /** Print one JSON document on stdout instead of human output. */
  readonly json: boolean
  /** Show help for the command. */
  readonly help: boolean
  /** Disable colors. Also set by `NO_COLOR` and when stdout is not a TTY. */
  readonly noColor: boolean
}

/** Terminal output helper passed to command handlers. */
export interface Output {
  /** True when an AI coding agent is detected: output is condensed, no colors, no spinners. */
  readonly agent: boolean
  /** True when `--json` is active. */
  readonly json: boolean
  /** True when ANSI colors are enabled. */
  readonly color: boolean
  /** Human line; suppressed in `--json` mode. */
  line(text?: string): void
  /** Human table; suppressed in `--json` mode. Condensed to `key=value` lines for agents. */
  table(rows: readonly Readonly<Record<string, unknown>>[], columns?: readonly string[]): void
  /** Success status line. */
  success(text: string): void
  /** Warning status line. */
  warn(text: string): void
  /** Always on stderr. */
  error(text: string): void
  /** The single JSON result printed in `--json` mode. Last call wins; printed once when the command ends. */
  result(data: unknown): void
}

/** Execution context passed to a command's `run` handler. */
export interface CommandContext<F extends FlagsShape = FlagsShape> {
  /** Parsed positional arguments keyed by {@link ArgDefinition.name}. */
  readonly args: Readonly<Record<string, string | string[] | undefined>>
  /** Parsed command flags merged with {@link GlobalFlags}. */
  readonly flags: InferFlags<F> & GlobalFlags
  /** Raw argument vector after the command name. */
  readonly argv: readonly string[]
  /** Structured output helper. */
  readonly output: Output
  /** Working directory for the command invocation. */
  readonly cwd: string
  /** Boots the app from `factoria.config.ts` (register + boot only). Cached per run. */
  app(): Promise<AppContext>
  /** Asks a yes/no question (`KernelOptions.confirm`, else stdin when it is a TTY, else no). */
  confirm(question: string): Promise<boolean>
  /** Environment of the run (`KernelOptions.env`, else `process.env`). */
  readonly env: Readonly<Record<string, string | undefined>>
}

/** Declarative specification of a CLI command passed to {@link defineCommand}. */
export interface CommandDefinition<F extends FlagsShape = FlagsShape> {
  /** Short summary shown in command listings and `--help`. */
  readonly description: string
  /** Positional arguments accepted by the command. */
  readonly args?: readonly ArgDefinition[]
  /** Named flags accepted by the command. */
  readonly flags?: F
  /** Hidden from `fct --help`. */
  readonly hidden?: boolean
  /**
   * Destroys data: `true` always, `'production'` only when `APP_ENV=production`. At an interactive terminal the user
   * must type the target database name first (a mismatch is FCT_E132); in production `--force` is also required.
   * The kernel adds `--force` and `--no-interaction` (`-n`) to such a command when it does not declare them.
   */
  readonly destructive?: boolean | 'production'
  /** The name the user must type for a destructive command. Default: the database of `--connection` (or the default connection). */
  confirmTarget?(context: CommandContext<F>): string | Promise<string>
  /** Exit code; `undefined` means 0. */
  run(context: CommandContext<F>): void | number | Promise<void | number>
}

/** A defined CLI command returned by {@link defineCommand}. */
export interface Command<F extends FlagsShape = FlagsShape> extends CommandLike {
  /** Discriminator tag. */
  readonly kind: 'command'
  /** `report:daily`; lowercase, `[a-z0-9-]+(:[a-z0-9-]+)*`. */
  readonly name: string
  /** Command specification. */
  readonly definition: CommandDefinition<F>
}

const COMMAND_NAME_PATTERN = /^[a-z0-9-]+(:[a-z0-9-]+)*$/

/**
 * Defines a CLI command with type-safe arguments and flags.
 */
export function defineCommand<const F extends FlagsShape = FlagsShape>(
  name: string,
  definition: CommandDefinition<F>,
): Command<F> {
  if (!COMMAND_NAME_PATTERN.test(name)) {
    throw new FactoriaError(
      'FCT_E061',
      `Invalid command name "${name}". Command names must match ^[a-z0-9-]+(:[a-z0-9-]+)*$`,
    )
  }

  if (definition.args) {
    for (let i = 0; i < definition.args.length; i++) {
      const arg = definition.args[i]!
      if (arg.variadic && i !== definition.args.length - 1) {
        throw new FactoriaError(
          'FCT_E061',
          `Invalid arguments for command "${name}": only the last argument may be variadic.`,
        )
      }
    }
  }

  return {
    kind: 'command',
    name,
    description: definition.description,
    definition,
  }
}
