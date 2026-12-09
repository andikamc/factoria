import { existsSync, mkdirSync, writeFileSync } from '@factoria-js/support/fs'
import { dirname, relative, resolve } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import { findConfigFile } from './project.ts'

/** The project root: the folder of `factoria.config.ts` found from `cwd`, else `cwd` itself. */
export function projectRoot(cwd: string): string {
  const config = findConfigFile(cwd)
  return config === undefined ? resolve(cwd) : dirname(config)
}

/**
 * Writes new files under `root` (paths relative to it). Never overwrites: when any target exists,
 * nothing is written and FCT_E099 names the files. Writes use `flag: 'wx'` as a second guard
 * against a file created between the check and the write.
 */
export function writeNewFiles(root: string, files: Readonly<Record<string, string>>): string[] {
  const targets = Object.keys(files).map((name) => resolve(root, name))
  const existing = targets.filter((path) => existsSync(path))
  if (existing.length > 0) {
    throw new FactoriaError(
      'FCT_E099',
      `Refusing to overwrite existing file(s): ${existing.map((path) => relative(root, path) || path).join(', ')}.`,
      { meta: { files: existing } },
    )
  }
  for (const [name, content] of Object.entries(files)) {
    const path = resolve(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content, { encoding: 'utf8', flag: 'wx' })
  }
  return targets
}
