import { existsSync } from '@factoria-js/support/fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FactoriaError } from '@factoria-js/core'
import type { FactoriaConfig } from '@factoria-js/core'

/**
 * Searches for `factoria.config.ts` by walking up from the specified directory.
 */
export function findConfigFile(cwd: string): string | undefined {
  let dir = resolve(cwd)
  while (true) {
    const candidate = resolve(dir, 'factoria.config.ts')
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

export interface LoadedProject {
  readonly config: FactoriaConfig
  readonly rootDir: string
}

/**
 * Loads the project configuration from disk or via the provided loader.
 */
export async function loadProject(options: {
  readonly cwd?: string
  readonly loadConfig?: () => Promise<FactoriaConfig | undefined>
} = {}): Promise<LoadedProject> {
  if (options.loadConfig) {
    const config = await options.loadConfig()
    if (!config) {
      throw new FactoriaError(
        'FCT_E062',
        'factoria.config.ts was not found in the current directory or its parents.',
      )
    }
    return {
      config,
      rootDir: options.cwd ?? process.cwd(),
    }
  }

  const file = findConfigFile(options.cwd ?? process.cwd())
  if (!file) {
    throw new FactoriaError(
      'FCT_E062',
      'factoria.config.ts was not found in the current directory or its parents.',
    )
  }

  const mod = await import(pathToFileURL(file).href)
  const config = (mod.default ?? mod) as FactoriaConfig
  return {
    config,
    rootDir: dirname(file),
  }
}
