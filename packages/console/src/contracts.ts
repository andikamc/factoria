/**
 * Locked public contracts of `@factoria-js/console` (design §10).
 */
import type { AppContext, CommandLike, Lazy, FactoriaConfig } from '@factoria-js/core'

export type FlagType = 'string' | 'boolean' | 'number'

export interface FlagDefinition<T extends FlagType = FlagType> {
  readonly type: T
  readonly description: string
  readonly short?: string
  readonly default?: FlagValue<T>
  readonly multiple?: boolean
}

export type FlagValue<T extends FlagType> = T extends 'string' ? string : T extends 'boolean' ? boolean : number

export interface ArgDefinition {
  readonly name: string
  readonly description: string
  readonly required?: boolean
  /** Collects the remaining positionals. Only the last argument may be variadic. */
  readonly variadic?: boolean
}

export type FlagsShape = Readonly<Record<string, FlagDefinition>>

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
  readonly help: boolean
  /** Disable colors. Also set by `NO_COLOR` and when stdout is not a TTY. */
  readonly noColor: boolean
}

export interface Output {
  /** True when an AI coding agent is detected: output is condensed, no colors, no spinners. */
  readonly agent: boolean
  readonly json: boolean
  readonly color: boolean
  /** Human line; suppressed in `--json` mode. */
  line(text?: string): void
  /** Human table; suppressed in `--json` mode. Condensed to `key=value` lines for agents. */
  table(rows: readonly Readonly<Record<string, unknown>>[], columns?: readonly string[]): void
  success(text: string): void
  warn(text: string): void
  /** Always on stderr. */
  error(text: string): void
  /** The single JSON result printed in `--json` mode. Last call wins; printed once when the command ends. */
  result(data: unknown): void
}

export interface CommandContext<F extends FlagsShape = FlagsShape> {
  readonly args: Readonly<Record<string, string | string[] | undefined>>
  readonly flags: InferFlags<F> & GlobalFlags
  readonly argv: readonly string[]
  readonly output: Output
  readonly cwd: string
  /** Boots the app from `factoria.config.ts` (register + boot only). Cached per run. */
  app(): Promise<AppContext>
  /** Asks a yes/no question (`KernelOptions.confirm`, else stdin when it is a TTY, else no). */
  confirm(question: string): Promise<boolean>
  /** Environment of the run (`KernelOptions.env`, else `process.env`). */
  readonly env: Readonly<Record<string, string | undefined>>
}

export interface CommandDefinition<F extends FlagsShape = FlagsShape> {
  readonly description: string
  readonly args?: readonly ArgDefinition[]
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

export interface Command<F extends FlagsShape = FlagsShape> extends CommandLike {
  readonly kind: 'command'
  /** `report:daily`; lowercase, `[a-z0-9-]+(:[a-z0-9-]+)*`. */
  readonly name: string
  readonly definition: CommandDefinition<F>
}

// ─────────────────────────────────────────────────────────────────────────────
// Recipes for `fct add`. A recipe is data: it never runs code in the project.
// Packages ship one as the default export of a `./recipe` subpath export.
// ─────────────────────────────────────────────────────────────────────────────

/** An import to add to `factoria.config.ts`. Skipped when the same specifier is already imported. */
export interface RecipeImport {
  /** Named bindings, e.g. `['http']`. */
  readonly names: readonly string[]
  readonly from: string
}

export interface RecipeEnvKey {
  readonly key: string
  /** Written to `.env.example`. Never a real secret. */
  readonly example: string
  /** One-line comment written above the key. */
  readonly comment?: string
}

export interface RecipeFile {
  /** Path relative to the project root, e.g. `config/http.ts`. Must stay inside the project. */
  readonly path: string
  readonly content: string
}

export interface Recipe {
  readonly kind: 'recipe'
  /** The package the recipe belongs to, e.g. `@factoria-js/http`. */
  readonly package: string
  /** Packages installed as dependencies, defaulting to `[package]`. */
  readonly dependencies?: readonly string[]
  readonly devDependencies?: readonly string[]
  readonly imports?: readonly RecipeImport[]
  /** Expressions appended to `plugins: [...]` in `factoria.config.ts`, e.g. `http()`. */
  readonly plugins?: readonly string[]
  /** Created when missing; an existing file with other content stops the recipe (FCT_E064). */
  readonly files?: readonly RecipeFile[]
  readonly env?: readonly RecipeEnvKey[]
  /** Printed after a successful apply. */
  readonly nextSteps?: readonly string[]
}

export type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun'

/** One file change planned by `fct add`; nothing is written until the plan is confirmed. */
export interface PlannedChange {
  readonly path: string
  readonly action: 'create' | 'update'
  readonly before: string | undefined
  readonly after: string
}

export interface RecipePlan {
  readonly recipe: Recipe
  readonly packageManager: PackageManager
  /** The install command, or `undefined` when every dependency is already declared. */
  readonly install: { readonly command: string; readonly args: readonly string[] } | undefined
  readonly changes: readonly PlannedChange[]
}

export interface Kernel {
  register(command: Lazy<Command>): void
  commands(): Promise<readonly Command[]>
  /** Parses argv (without node and script), runs the command, returns the exit code. Never calls process.exit. */
  run(argv: readonly string[]): Promise<number>
}

export interface KernelOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly stdout?: { write(chunk: string): unknown; readonly isTTY?: boolean }
  readonly stderr?: { write(chunk: string): unknown }
  /** Override project loading (tests). */
  readonly loadConfig?: () => Promise<FactoriaConfig | undefined>
  /** Answers yes/no questions such as "apply these changes?". Default: read a line from stdin when it is a TTY, else no. */
  readonly confirm?: (question: string) => Promise<boolean>
  /**
   * Where the destructive-command prompt reads the typed name and writes the question. Default `process.stdin` /
   * `process.stderr`. The prompt only runs when `input.isTTY` is true (and not in CI or with `--no-interaction`).
   */
  readonly prompt?: { readonly input: NodeJS.ReadableStream & { readonly isTTY?: boolean }; readonly output: NodeJS.WritableStream }
}
