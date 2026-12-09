import { constants } from '@factoria-js/support/fs'
import { access, stat } from '@factoria-js/support/fs/promises'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import type { OptimizerName } from './contracts.ts'

/** Finds an optimizer binary by name. Resolves to its absolute path, or `undefined` when it is not installed. */
export type BinaryResolver = (name: OptimizerName) => Promise<string | undefined>

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK)
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

/** Searches PATH for `name`. Relative PATH entries are skipped, so a directory in the current folder never runs code. */
async function findOnPath(name: string, envPath: string): Promise<string | undefined> {
  for (const dir of envPath.split(delimiter)) {
    if (dir === '' || !isAbsolute(dir)) continue
    const candidate = join(dir, name)
    if (await isExecutableFile(candidate)) return candidate
  }
  return undefined
}

/**
 * Creates the resolver of one optimizer instance. An explicit override wins: a value with a path separator is
 * used as given, a bare name is searched on PATH. Otherwise the optimizer's own fixed name is searched on PATH.
 * Each answer is cached for the life of the resolver.
 */
export function createBinaryResolver(overrides: Partial<Record<OptimizerName, string>>, env: NodeJS.ProcessEnv = process.env): BinaryResolver {
  const cache = new Map<OptimizerName, Promise<string | undefined>>()
  const lookup = async (name: OptimizerName): Promise<string | undefined> => {
    const override = overrides[name]
    if (override === undefined || override === '') return findOnPath(name, env.PATH ?? '')
    if (/[\\/]/.test(override)) {
      const explicit = resolve(override)
      return (await isExecutableFile(explicit)) ? explicit : undefined
    }
    return findOnPath(override, env.PATH ?? '')
  }
  return (name) => {
    let found = cache.get(name)
    if (found === undefined) {
      found = lookup(name)
      cache.set(name, found)
    }
    return found
  }
}
