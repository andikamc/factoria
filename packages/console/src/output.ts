import { styleText } from 'node:util'
import type { Output } from './contracts.ts'

const AGENT_ENV_VARS = [
  'CLAUDECODE',
  'CLAUDE_CODE',
  'CURSOR_AGENT',
  'CODEX_SANDBOX',
  'GEMINI_CLI',
  'AIDER',
  'NEURON_AGENT',
  'AI_AGENT',
] as const

/**
 * Detects whether the current process is running inside an AI coding agent environment.
 */
export function detectAgent(
  env: Readonly<Record<string, string | undefined>> = process.env,
  stdout?: { readonly isTTY?: boolean },
): boolean {
  for (const v of AGENT_ENV_VARS) {
    const val = env[v]
    if (val !== undefined && val !== '') return true
  }

  const isCi = env.CI !== undefined && env.CI !== '' && env.CI !== 'false' && env.CI !== '0'
  const isTty = stdout?.isTTY === true
  const isTermDumb = env.TERM === 'dumb'

  if (!isCi && !isTty && isTermDumb) {
    return true
  }

  return false
}

export interface CreateOutputOptions {
  readonly json?: boolean
  readonly agent?: boolean
  readonly color?: boolean
  readonly stdout?: { write(chunk: string): unknown; readonly isTTY?: boolean }
  readonly stderr?: { write(chunk: string): unknown }
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface OutputInstance extends Output {
  /** Prints the single JSON result in --json mode. */
  flush(): void
}

/**
 * Creates an agent-aware Output implementation.
 */
export function createOutput(options: CreateOutputOptions = {}): OutputInstance {
  const env = options.env ?? process.env
  const stdout = options.stdout ?? process.stdout
  const stderr = options.stderr ?? process.stderr

  const isAgent = options.agent ?? detectAgent(env, stdout)
  const isJson = Boolean(options.json)

  let isColor = false
  if (isAgent) {
    isColor = false
  } else if (options.color !== undefined) {
    isColor = options.color
  } else {
    const noColor = env.NO_COLOR !== undefined && env.NO_COLOR !== ''
    const isTty = stdout?.isTTY === true
    isColor = isTty && !noColor
  }

  let jsonResult: unknown = undefined
  let hasJsonResult = false

  return {
    get agent(): boolean {
      return isAgent
    },
    get json(): boolean {
      return isJson
    },
    get color(): boolean {
      return isColor
    },

    line(text?: string): void {
      if (isJson) return
      stdout.write((text ?? '') + '\n')
    },

    table(rows: readonly Readonly<Record<string, unknown>>[], columns?: readonly string[]): void {
      if (isJson || rows.length === 0) return

      const cols = columns ? [...columns] : Array.from(new Set(rows.flatMap((r) => Object.keys(r))))
      if (cols.length === 0) return

      if (isAgent) {
        for (const row of rows) {
          const pairs = cols.map((c) => `${c}=${String(row[c] ?? '')}`)
          stdout.write(pairs.join(' ') + '\n')
        }
        return
      }

      const widths: Record<string, number> = {}
      for (const col of cols) {
        let maxW = col.length
        for (const row of rows) {
          const str = String(row[col] ?? '')
          if (str.length > maxW) maxW = str.length
        }
        widths[col] = maxW
      }

      const header = cols.map((col) => col.padEnd(widths[col]!)).join('  ')
      const divider = cols.map((col) => '-'.repeat(widths[col]!)).join('  ')

      if (isColor) {
        stdout.write(styleText('bold', header) + '\n')
      } else {
        stdout.write(header + '\n')
      }
      stdout.write(divider + '\n')

      for (const row of rows) {
        const line = cols.map((col) => String(row[col] ?? '').padEnd(widths[col]!)).join('  ')
        stdout.write(line + '\n')
      }
    },

    success(text: string): void {
      if (isJson) return
      if (isColor) {
        stdout.write(styleText('green', '✔ ') + text + '\n')
      } else {
        stdout.write('✔ ' + text + '\n')
      }
    },

    warn(text: string): void {
      if (isJson) return
      if (isColor) {
        stdout.write(styleText('yellow', '▲ ') + text + '\n')
      } else {
        stdout.write('[WARN] ' + text + '\n')
      }
    },

    error(text: string): void {
      if (isColor) {
        stderr.write(styleText('red', text) + '\n')
      } else {
        stderr.write(text + '\n')
      }
    },

    result(data: unknown): void {
      jsonResult = data
      hasJsonResult = true
    },

    flush(): void {
      if (isJson && hasJsonResult) {
        stdout.write(JSON.stringify(jsonResult, null, 2) + '\n')
      }
    },
  }
}
