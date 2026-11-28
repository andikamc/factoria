import { FactoriaError } from '@factoria-js/core'
import type { Recipe } from '../contracts.ts'

/** Identifier characters allowed in imported binding names. */
function isIdentifier(name: string): boolean {
  if (name.length === 0) return false
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index)
    const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36
    const digit = code >= 48 && code <= 57
    if (!(letter || (digit && index > 0))) return false
  }
  return true
}

/** A recipe file path must be relative and stay inside the project. */
function isSafeRelativePath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.startsWith('\\') || path.includes('\0')) return false
  if (path.length > 1 && path[1] === ':') return false
  return path.split(/[\\/]/).every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

/** `KEY` style env names. */
function isEnvKey(key: string): boolean {
  if (key.length === 0) return false
  for (let index = 0; index < key.length; index++) {
    const code = key.charCodeAt(index)
    const upper = code >= 65 && code <= 90
    const digit = code >= 48 && code <= 57
    if (!(upper || code === 95 || (digit && index > 0))) return false
  }
  return true
}

/**
 * Declares a recipe for `fct add`. Packages export it as the default export of a
 * `./recipe` subpath. The recipe is validated here, so a bad recipe fails when it is loaded,
 * not halfway through writing files.
 */
export function defineRecipe(recipe: Omit<Recipe, 'kind'>): Recipe {
  const fail = (reason: string): never => {
    throw new FactoriaError('FCT_E064', `[${recipe.package}] Invalid recipe: ${reason}.`)
  }
  for (const entry of recipe.imports ?? []) {
    if (entry.from === '' || entry.from.includes('\n') || entry.from.includes("'")) fail(`bad import source "${entry.from}"`)
    for (const name of entry.names) if (!isIdentifier(name)) fail(`bad import name "${name}"`)
  }
  for (const plugin of recipe.plugins ?? []) {
    if (plugin.trim() === '' || plugin.includes('\n')) fail(`bad plugin expression "${plugin}"`)
  }
  for (const file of recipe.files ?? []) {
    if (!isSafeRelativePath(file.path)) fail(`file path "${file.path}" must be relative and stay inside the project`)
  }
  for (const env of recipe.env ?? []) {
    if (!isEnvKey(env.key)) fail(`env key "${env.key}" must be UPPER_SNAKE_CASE`)
    if (env.example.includes('\n') || (env.comment ?? '').includes('\n')) fail(`env key "${env.key}" has a multi-line value or comment`)
  }
  return Object.freeze({ kind: 'recipe', ...recipe })
}

/** True for a value that looks like a recipe (used when loading a package's `./recipe` export). */
export function isRecipe(value: unknown): value is Recipe {
  return typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'recipe' && typeof (value as { package?: unknown }).package === 'string'
}
