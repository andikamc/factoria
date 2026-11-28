import { parseArgs } from 'node:util'
import { FactoriaError } from '@factoria-js/core'
import type {
  ArgDefinition,
  FlagsShape,
  GlobalFlags,
  InferFlags,
} from './contracts.ts'

export interface ArgvDefinition<F extends FlagsShape = FlagsShape> {
  readonly description?: string
  readonly args?: readonly ArgDefinition[]
  readonly flags?: F
}

export interface ParsedArgv<F extends FlagsShape = FlagsShape> {
  readonly args: Readonly<Record<string, string | string[] | undefined>>
  readonly flags: InferFlags<F> & GlobalFlags
  readonly positionals: readonly string[]
}

function toKebabCase(str: string): string {
  return str.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
}

/**
 * Parses argv against a command definition, handling flags, global flags, and arguments.
 */
export function parseArgv<const F extends FlagsShape = FlagsShape>(
  definition: ArgvDefinition<F>,
  argv: readonly string[],
): ParsedArgv<F> {
  type OptionConfig = {
    type: 'string' | 'boolean'
    multiple?: boolean
    short?: string
  }

  const options: Record<string, OptionConfig> = {
    help: { type: 'boolean', short: 'h' },
    json: { type: 'boolean' },
    'no-color': { type: 'boolean' },
    noColor: { type: 'boolean' },
  }

  const flagsDef = definition.flags ?? ({} as F)

  for (const [name, def] of Object.entries(flagsDef)) {
    const optType = def.type === 'boolean' ? 'boolean' : 'string'
    const opt: OptionConfig = { type: optType }
    if (def.multiple !== undefined) opt.multiple = def.multiple
    if (def.short !== undefined) opt.short = def.short
    options[name] = opt

    const kebab = toKebabCase(name)
    if (kebab !== name && options[kebab] === undefined) {
      const kebabOpt: OptionConfig = { type: optType }
      if (def.multiple !== undefined) kebabOpt.multiple = def.multiple
      options[kebab] = kebabOpt
    }
  }

  let parsed: { values: Record<string, unknown>; positionals: string[] }
  try {
    parsed = parseArgs({
      args: [...argv],
      options,
      strict: true,
      allowPositionals: true,
    })
  } catch (error) {
    throw new FactoriaError('FCT_E061', (error as Error).message, { cause: error })
  }

  const globalFlags: GlobalFlags = {
    json: Boolean(parsed.values.json),
    help: Boolean(parsed.values.help),
    noColor: Boolean(parsed.values['no-color'] || parsed.values.noColor),
  }

  const commandFlags: Record<string, unknown> = Object.create(null)

  for (const [name, def] of Object.entries(flagsDef)) {
    const kebab = toKebabCase(name)
    let rawVal = parsed.values[name]
    if (rawVal === undefined && kebab !== name) {
      rawVal = parsed.values[kebab]
    }
    if (rawVal === undefined && def.default !== undefined) {
      rawVal = def.default
    }

    if (def.type === 'number') {
      if (rawVal !== undefined) {
        if (def.multiple) {
          const rawArr = Array.isArray(rawVal) ? rawVal : [rawVal]
          const nums: number[] = []
          for (const item of rawArr) {
            const s = String(item).trim()
            const n = Number(s)
            if (s === '' || Number.isNaN(n) || !Number.isFinite(n)) {
              throw new FactoriaError('FCT_E061', `Flag "--${name}" requires a valid number, got "${item}".`)
            }
            nums.push(n)
          }
          commandFlags[name] = nums
        } else {
          const s = String(rawVal).trim()
          const n = Number(s)
          if (s === '' || Number.isNaN(n) || !Number.isFinite(n)) {
            throw new FactoriaError('FCT_E061', `Flag "--${name}" requires a valid number, got "${rawVal}".`)
          }
          commandFlags[name] = n
        }
      } else {
        commandFlags[name] = undefined
      }
    } else if (def.type === 'boolean') {
      commandFlags[name] = rawVal !== undefined ? Boolean(rawVal) : (def.default ?? false)
    } else {
      commandFlags[name] = rawVal
    }
  }

  const argDefs: readonly ArgDefinition[] = definition.args ?? []
  const argsResult: Record<string, string | string[] | undefined> = Object.create(null)
  let posIndex = 0

  if (!globalFlags.help) {
    for (let i = 0; i < argDefs.length; i++) {
      const argDef = argDefs[i]!
      if (argDef.variadic) {
        const remaining = parsed.positionals.slice(posIndex)
        if (argDef.required && remaining.length === 0) {
          throw new FactoriaError('FCT_E061', `Missing required argument: <${argDef.name}>.`)
        }
        argsResult[argDef.name] = remaining.length > 0 ? remaining : []
        posIndex = parsed.positionals.length
        break
      } else {
        const val = parsed.positionals[posIndex]
        if (val === undefined) {
          if (argDef.required) {
            throw new FactoriaError('FCT_E061', `Missing required argument: <${argDef.name}>.`)
          }
          argsResult[argDef.name] = undefined
        } else {
          argsResult[argDef.name] = val
          posIndex++
        }
      }
    }

    if (posIndex < parsed.positionals.length) {
      throw new FactoriaError('FCT_E061', `Unexpected argument: "${parsed.positionals[posIndex]}".`)
    }
  }

  return {
    args: argsResult,
    flags: { ...commandFlags, ...globalFlags } as InferFlags<F> & GlobalFlags,
    positionals: parsed.positionals,
  }
}
