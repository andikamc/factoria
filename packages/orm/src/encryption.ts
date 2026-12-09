/**
 * Encrypted columns (`col.encrypted()`). The model holds plain strings; the database holds AES-256-GCM
 * ciphertext bound to `table.column`. A deterministic column also stores one blind index (an HMAC of the
 * value) in `<column>_bidx`, which `where()` and `whereIn()` search. Plaintext never reaches the database,
 * the change history or an error message.
 */
import { EncrypterToken, FactoriaError } from '@factoria-js/core'
import type { Encrypter } from '@factoria-js/core'
import { snakeCase } from '@factoria-js/support'
import type { ModelDefinition } from './contracts.ts'
import { scopedValue } from './runtime.ts'

/** The `encrypted` option of a column, as `col.encrypted({ deterministic })` sets it. */
export interface EncryptedOption {
  readonly deterministic: boolean
}

/** Suffix of the column that holds a deterministic encrypted column's blind index. */
export const INDEX_SUFFIX = '_bidx'

/** What the change history stores in place of an encrypted value, old or new. */
export const ENCRYPTED_MARK = '[ENCRYPTED]'

let app: Encrypter | undefined
const deterministicModels: ModelDefinition[] = []

/** The `encrypted` option of an attribute, or undefined for a plain column. */
export function encryptedOf(definition: ModelDefinition, attribute: string): EncryptedOption | undefined {
  return definition.columns[attribute]?.encrypted
}

/** The attributes declared with `col.encrypted()`. */
export function encryptedAttributes(definition: ModelDefinition): string[] {
  return Object.keys(definition.columns).filter((attribute) => encryptedOf(definition, attribute) !== undefined)
}

/** The blind-index column of a database column: `email` → `email_bidx`. */
export function indexColumn(column: string): string {
  return `${column}${INDEX_SUFFIX}`
}

/** Remembers a model with a deterministic column, so `useEncrypter()` can check it against the encrypter. */
export function registerEncrypted(definition: ModelDefinition): void {
  if (encryptedAttributes(definition).some((attribute) => encryptedOf(definition, attribute)?.deterministic === true)) deterministicModels.push(definition)
}

/**
 * Sets the app encrypter that encrypted columns use. The orm() plugin calls it at boot with the app's
 * `EncrypterToken`; tests call it directly. Throws FCT_E024 when a model with a deterministic column is already
 * defined and the encrypter has no `blindIndexes`. Models defined later are checked at their first write or search.
 */
export function useEncrypter(encrypter: Encrypter | undefined): void {
  if (encrypter !== undefined && encrypter.blindIndexes === undefined) {
    for (const definition of deterministicModels) {
      const attribute = encryptedAttributes(definition).find((name) => encryptedOf(definition, name)?.deterministic === true)!
      throw new FactoriaError('FCT_E024', `${definition.table}.${attribute} is a deterministic encrypted column, but the app encrypter has no blindIndexes: build it with createEncrypter() from @factoria-js/core.`)
    }
  }
  app = encrypter
}

/** The database column of an attribute, honouring a `column` option. */
function columnOf(definition: ModelDefinition, attribute: string): string {
  return definition.columns[attribute]?.column ?? snakeCase(attribute)
}

/** The AAD and HKDF purpose of an encrypted column: `table.column`. */
function purposeOf(definition: ModelDefinition, attribute: string): string {
  return `${definition.table}.${columnOf(definition, attribute)}`
}

/**
 * The encrypter of the running app's container when one is active, else the module-level encrypter that
 * `useEncrypter()` sets (standalone use and tests outside `container.run()`).
 */
function encrypterFor(definition: ModelDefinition, attribute: string): Encrypter {
  const encrypter = scopedValue(EncrypterToken) ?? app
  if (encrypter === undefined) {
    throw new FactoriaError('FCT_E024', `${definition.table}.${attribute} is encrypted, but no app encrypter is set: register the orm() plugin, or call useEncrypter(encrypter) in tests.`)
  }
  return encrypter
}

/**
 * Throws FCT_E024 naming the model, the column and the refused operation. Every encrypted-column refusal goes
 * through here, so the message always says which model and column were refused.
 */
export function refuse(definition: ModelDefinition, attribute: string, operation: string): never {
  throw new FactoriaError('FCT_E024', `${definition.table}.${attribute} is an encrypted column: ${operation}.`)
}

/**
 * The blind indexes of a plain value, one per key the app accepts, current key first. Each is HMAC-SHA256 under a
 * key derived from that key and `table.column`, so a row written under an older key still matches.
 */
export function blindIndexesOf(definition: ModelDefinition, attribute: string, value: unknown): string[] {
  if (typeof value !== 'string') {
    const kind = value === null || value === undefined ? 'null (use whereNull() or whereNotNull() instead)' : typeof value
    throw new FactoriaError('FCT_E024', `${definition.table}.${attribute} is an encrypted column: it can only be searched with strings, not ${kind}.`)
  }
  const encrypter = encrypterFor(definition, attribute)
  if (encrypter.blindIndexes === undefined) {
    throw new FactoriaError('FCT_E024', `${definition.table}.${attribute} is a deterministic encrypted column, but the app encrypter has no blindIndexes: build it with createEncrypter() from @factoria-js/core.`)
  }
  return [...encrypter.blindIndexes(value, purposeOf(definition, attribute))]
}

/** The stored form of a value written to an encrypted attribute: its ciphertext and, when deterministic, its index. */
export function seal(definition: ModelDefinition, attribute: string, value: unknown): { readonly ciphertext: string | null; readonly index: string | null } {
  if (value === null || value === undefined) return { ciphertext: null, index: null }
  if (typeof value !== 'string') {
    throw new FactoriaError('FCT_E024', `${definition.table}.${attribute} is an encrypted column: write a string, not ${typeof value}.`)
  }
  const ciphertext = encrypterFor(definition, attribute).encrypt(value, purposeOf(definition, attribute))
  const index = encryptedOf(definition, attribute)?.deterministic === true ? blindIndexesOf(definition, attribute, value)[0]! : null
  return { ciphertext, index }
}

/**
 * The stored columns of one attribute with its value: a plain attribute is its own column; an encrypted one is
 * its ciphertext column plus, when deterministic, its blind-index column. Used by the bulk write paths that
 * compile SQL directly, so no plaintext reaches the database.
 */
export function storedColumns(definition: ModelDefinition, attribute: string, value: unknown): ReadonlyArray<readonly [string, unknown]> {
  const column = columnOf(definition, attribute)
  if (encryptedOf(definition, attribute) === undefined) return [[column, value]]
  const sealed = seal(definition, attribute, value)
  return sealed.index === null ? [[column, sealed.ciphertext]] : [[column, sealed.ciphertext], [indexColumn(column), sealed.index]]
}

/** A stored column value as the model reads it: decrypted for an encrypted attribute, unchanged otherwise. */
export function readColumn(definition: ModelDefinition, attribute: string, stored: unknown): unknown {
  if (encryptedOf(definition, attribute) === undefined || stored === null || stored === undefined) return stored
  return encrypterFor(definition, attribute).decrypt(stored as string, purposeOf(definition, attribute))
}
