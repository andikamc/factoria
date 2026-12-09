import { readdir } from '@factoria-js/support/fs/promises'
import { basename, extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FactoriaError } from './errors.ts'
import type { Config, ConfigPath, ConfigRepository, PathValue, FactoriaConfig } from './contracts.ts'

type Tree = Record<string, unknown>

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Identity helper that types `factoria.config.ts`. */
export function defineConfig(config: FactoriaConfig): FactoriaConfig {
  return config
}

function isPlainObject(value: unknown): value is Tree {
  if (typeof value !== 'object' || value === null) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Deep-copies `value` into prototype-less objects, rejecting forbidden keys and cycles. */
function cloneSafe(value: unknown, path: string, ancestors: object[]): unknown {
  if (Array.isArray(value)) {
    if (ancestors.includes(value)) throw new FactoriaError('FCT_E011', `Config "${path}" contains a circular reference.`)
    return value.map((item, index) => cloneSafe(item, `${path}.${index}`, [...ancestors, value]))
  }
  if (!isPlainObject(value)) return value
  if (ancestors.includes(value)) throw new FactoriaError('FCT_E011', `Config "${path}" contains a circular reference.`)
  const out: Tree = Object.create(null)
  for (const key of Object.keys(value)) {
    const childPath = path === '' ? key : `${path}.${key}`
    if (FORBIDDEN_KEYS.has(key)) {
      throw new FactoriaError('FCT_E011', `Config key "${childPath}" is forbidden; "__proto__", "constructor" and "prototype" cannot be used.`, {
        meta: { path: childPath },
      })
    }
    out[key] = cloneSafe(value[key], childPath, [...ancestors, value])
  }
  return out
}

function mergeInto(target: Tree, source: Tree): void {
  for (const key of Object.keys(source)) {
    const incoming = source[key]
    const existing = Object.hasOwn(target, key) ? target[key] : undefined
    if (isPlainObject(incoming) && isPlainObject(existing)) mergeInto(existing, incoming)
    else target[key] = incoming
  }
}

/**
 * Deep-merges config trees (later wins; arrays are replaced). Keys named `__proto__`,
 * `constructor` or `prototype` are rejected with FCT_E011. The result is prototype-less.
 */
export function mergeConfig(...sources: readonly Readonly<Record<string, unknown>>[]): Tree {
  const result: Tree = Object.create(null)
  for (const source of sources) mergeInto(result, cloneSafe(source, '', []) as Tree)
  return result
}

function deepFreeze(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return
  if (!Array.isArray(value) && !isPlainObject(value)) return
  Object.freeze(value)
  for (const child of Object.values(value)) deepFreeze(child)
}

function walk(tree: Tree, path: string): { readonly found: boolean; readonly value: unknown } {
  let current: unknown = tree
  for (const segment of path.split('.')) {
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, segment)) return { found: false, value: undefined }
    current = (current as Tree)[segment]
  }
  return { found: true, value: current }
}

/** Creates a read-only repository over a deep-merged, deeply frozen copy of `tree`. */
export function createConfigRepository(tree: Readonly<Record<string, unknown>>): ConfigRepository {
  const data = mergeConfig(tree)
  deepFreeze(data)
  return {
    get: <P extends ConfigPath>(path: P) => walk(data, path).value as PathValue<Config, P>,
    raw: (path) => walk(data, path).value,
    has: (path) => walk(data, path).found,
    all: () => data,
  }
}

let currentConfig: ConfigRepository | undefined

/**
 * Makes `repository` the one read by `config()`.
 * @internal
 */
export function setCurrentConfig(repository: ConfigRepository | undefined): void {
  currentConfig = repository
}

/** Typed read of the current application's config. A wrong path is a compile error. */
export function config<P extends ConfigPath>(path: P): PathValue<Config, P> {
  if (currentConfig === undefined) {
    throw new FactoriaError('FCT_E011', `config('${path}') was called before an application registered its config.`)
  }
  return currentConfig.get(path)
}

/** Imports every `config/*.ts` file of `rootDir` (sorted); each default export lands under the file's base name. */
export async function loadConfigDir(rootDir: string): Promise<Tree> {
  const dir = join(rootDir, 'config')
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.create(null) as Tree
    throw error
  }
  const tree: Tree = Object.create(null)
  for (const file of names.filter((name) => extname(name) === '.ts').sort()) {
    const key = basename(file, '.ts')
    if (FORBIDDEN_KEYS.has(key)) throw new FactoriaError('FCT_E011', `Config file name "${file}" is forbidden.`)
    const loaded = (await import(pathToFileURL(join(dir, file)).href)) as { readonly default?: unknown }
    if (!isPlainObject(loaded.default)) {
      throw new FactoriaError('FCT_E011', `config/${file} must export a plain object as its default export.`)
    }
    tree[key] = loaded.default
  }
  return tree
}
