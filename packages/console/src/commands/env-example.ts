import { existsSync, readFileSync, writeFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { Env, FactoriaError } from '@factoria-js/core'
import type { EnvRule, EnvShape } from '@factoria-js/core'
import { defineCommand } from '../command.ts'
import { loadProject } from '../project.ts'

/** Environment variables read directly by `@factoria-js/core` (`createApp`, `loadEnv`, `createEncrypter`). */
const CORE_ENV_SHAPE: EnvShape = {
  APP_ENV: Env.string({
    default: 'local',
    description: 'Application environment (e.g. local, test, production)',
    group: 'App',
  }),
  APP_DEBUG: {
    ...Env.boolean({
      description: 'Debug pages and error details; defaults to true only when APP_ENV=local',
      group: 'App',
    }),
    optional: true,
  },
  APP_KEY: Env.secret({
    description: '32 random bytes (base64:...); used for encryption',
    group: 'App',
  }),
  APP_PREVIOUS_KEYS: Env.secret({
    optional: true,
    description: 'Old keys still accepted for decryption while rotating APP_KEY (comma-separated)',
    group: 'App',
  }),
}

/** The default written for a rule, as text; empty when there is none or the value is a secret. */
function defaultText(rule: EnvRule<unknown>): string {
  if (rule.secret) return ''
  const value = rule.default
  if (value === undefined) return ''
  if (Array.isArray(value)) return value.join(',')
  if (typeof value === 'object' && value !== null) return JSON.stringify(value)
  return String(value)
}

/** Renders `.env.example` for a definition. Groups are written in first-seen order; ungrouped rules come first. */
export function renderEnvExample(shape: EnvShape): string {
  const groups = new Map<string, string[]>()
  const ungrouped: string[] = []
  for (const [key, rule] of Object.entries(shape)) {
    const lines: string[] = []
    if (rule.description !== undefined) lines.push(`# ${rule.description}`)
    if (rule.optional === true) lines.push('# optional')
    if (rule.choices !== undefined) lines.push(`# one of: ${rule.choices.join(', ')}`)
    lines.push(`${key}=${defaultText(rule)}`)
    if (rule.group === undefined) {
      ungrouped.push(...lines)
    } else {
      const bucket = groups.get(rule.group) ?? []
      bucket.push(...lines)
      groups.set(rule.group, bucket)
    }
  }
  const blocks: string[] = []
  if (ungrouped.length > 0) blocks.push(ungrouped.join('\n'))
  for (const [group, lines] of groups) blocks.push([`# ── ${group} ──`, ...lines].join('\n'))
  return blocks.join('\n\n') + '\n'
}

/** Keys declared by the definition that the existing file does not set. */
function missingKeys(shape: EnvShape, content: string): string[] {
  const present = new Set(content.split('\n').map((line) => line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/)?.[1]).filter((key): key is string => key !== undefined))
  return Object.keys(shape).filter((key) => !present.has(key))
}

export const envExampleCommand = defineCommand('env:example', {
  description: 'Write .env.example from the env definition, or check that it lists every key',
  flags: {
    stdout: { type: 'boolean', description: 'Print the file instead of writing it', default: false },
    check: { type: 'boolean', description: 'Write nothing; exit 1 when a declared key is missing from .env.example', default: false },
    force: { type: 'boolean', description: 'Overwrite an existing .env.example', default: false },
    'include-core': { type: 'boolean', description: "Also include @factoria-js/core's variables (APP_ENV, APP_DEBUG, APP_KEY, APP_PREVIOUS_KEYS)", default: false },
  },
  async run({ output, flags, cwd }) {
    const project = await loadProject({ cwd })
    const appShape: EnvShape = project.config.env?.shape ?? {}
    const shape: EnvShape = flags['include-core'] ? { ...CORE_ENV_SHAPE, ...appShape } : appShape
    const target = resolve(project.rootDir, '.env.example')
    const content = renderEnvExample(shape)

    if (flags.stdout) {
      output.line(content.replace(/\n$/, ''))
      return 0
    }

    if (flags.check) {
      if (!existsSync(target)) {
        output.error('.env.example does not exist')
        return 1
      }
      const missing = missingKeys(shape, readFileSync(target, 'utf8'))
      if (missing.length === 0) {
        output.line('ok')
        return 0
      }
      for (const key of missing) output.error(`missing: ${key}`)
      return 1
    }

    if (existsSync(target) && flags.force !== true) {
      throw new FactoriaError('FCT_E099', 'Refusing to overwrite existing file(s): .env.example. Pass --force to replace it.', {
        meta: { files: [target] },
      })
    }
    writeFileSync(target, content, 'utf8')
    output.success(`Wrote ${target}`)
    return 0
  },
})
