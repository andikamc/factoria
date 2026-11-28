import { randomBytes } from 'node:crypto'
import { FactoriaError, createEncrypter } from '@factoria-js/core'
import type { Encrypter } from '@factoria-js/core'

/** First line of a whole-file encrypted env file. */
export const WHOLE_FILE_MARKER = '# fct-env v1 whole-file\n'
/** Prefix of an encrypted value in readable mode: `NAME=enc:v1:<base64>`. */
export const VALUE_PREFIX = 'enc:v1:'

const WHOLE_PURPOSE = 'fct-env:file'
/** `NAME=` part of an entry (an optional `export ` and spaces around `=` are kept as written), then the value. */
const ENTRY = /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*[ \t]*=[ \t]*)(.*)$/s

function invalid(message: string, cause?: unknown): FactoriaError {
  return new FactoriaError('FCT_E118', message, { expose: true, ...(cause === undefined ? {} : { cause }) })
}

/** A fresh key in the format `FACTORIA_ENV_KEY` expects. */
export function generateEnvKey(): string {
  return `base64:${randomBytes(32).toString('base64')}`
}

function encrypterFor(key: string | undefined): Encrypter {
  if (key === undefined || key === '') throw invalid('FACTORIA_ENV_KEY is not set: it must be "base64:" followed by 32 random bytes.')
  try {
    return createEncrypter({ key })
  } catch (cause) {
    throw invalid('FACTORIA_ENV_KEY is not valid: it must be "base64:" followed by 32 random bytes.', cause)
  }
}

const pack = (payload: string): string => Buffer.from(payload, 'utf8').toString('base64')
const unpack = (text: string): string => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw invalid('The encrypted env file is damaged.')
  return Buffer.from(text, 'base64').toString('utf8')
}

interface Piece {
  /** The text exactly as read, including its line ending(s). */
  readonly text: string
  /** Set for an `NAME=value` entry (which may span lines when a quoted value does). */
  readonly entry?: { readonly head: string; readonly value: string; readonly ending: string; readonly name: string }
}

/** Splits text into lines keeping every line ending (`\n`, `\r\n`, none at the end) so the pieces concatenate back byte for byte. */
function lines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/** Opening quote of an unterminated quoted value, if the value continues on the next line. */
function openQuote(value: string): string | undefined {
  const quote = value[0]
  if (quote !== '"' && quote !== "'" && quote !== '`') return undefined
  for (let index = 1; index < value.length; index += 1) {
    if (value[index] === '\\' && quote === '"') index += 1
    else if (value[index] === quote) return undefined
  }
  return quote
}

function parse(text: string): Piece[] {
  const pieces: Piece[] = []
  const all = lines(text)
  for (let index = 0; index < all.length; index += 1) {
    let line = all[index] as string
    const ending = /\r?\n$/.exec(line)?.[0] ?? ''
    const match = ENTRY.exec(line.slice(0, line.length - ending.length))
    if (match === null || /^\s*#/.test(line)) {
      pieces.push({ text: line })
      continue
    }
    const head = match[1] as string
    let value = match[2] as string
    let tail = ending
    // A quoted value that is not closed on this line continues on the next ones.
    if (openQuote(value) !== undefined) {
      let probe = index + 1
      let joined = value
      let lastEnding = ending
      while (probe < all.length) {
        const next = all[probe] as string
        const nextEnding = /\r?\n$/.exec(next)?.[0] ?? ''
        joined += lastEnding + next.slice(0, next.length - nextEnding.length)
        lastEnding = nextEnding
        probe += 1
        if (openQuote(joined) === undefined) {
          value = joined
          tail = nextEnding
          line = all.slice(index, probe).join('')
          index = probe - 1
          break
        }
      }
    }
    const name = head.replace(/^\s*(?:export\s+)?/, '').replace(/[ \t]*=[ \t]*$/, '')
    pieces.push({ text: line, entry: { head, value, ending: tail, name } })
  }
  return pieces
}

/**
 * Encrypts env file text.
 *
 * - Whole-file mode (default): the entire file becomes one authenticated blob behind a marker line.
 * - `readable: true`: every `NAME=value` keeps its `NAME=` and the value (everything after `=`, quotes and
 *   trailing comments included) becomes `enc:v1:<base64>`. Comments, blank lines and line endings stay as they were.
 *
 * `decryptEnv` returns the original text byte for byte.
 */
export function encryptEnv(text: string, key: string | undefined, options: { readonly readable?: boolean } = {}): string {
  const encrypter = encrypterFor(key)
  if (options.readable !== true) return `${WHOLE_FILE_MARKER}${pack(encrypter.encrypt(text, WHOLE_PURPOSE))}\n`
  return parse(text)
    .map((piece) => {
      if (piece.entry === undefined) return piece.text
      const { head, value, ending, name } = piece.entry
      if (value === '') return piece.text // nothing to protect
      return `${head}${VALUE_PREFIX}${pack(encrypter.encrypt(value, `fct-env:${name}`))}${ending}`
    })
    .join('')
}

/** Reverses {@link encryptEnv}. Any change to the file, or the wrong key, is FCT_E118. */
export function decryptEnv(text: string, key: string | undefined): string {
  const encrypter = encrypterFor(key)
  try {
    if (text.startsWith(WHOLE_FILE_MARKER)) {
      return encrypter.decrypt(unpack(text.slice(WHOLE_FILE_MARKER.length).trim()), WHOLE_PURPOSE)
    }
    return parse(text)
      .map((piece) => {
        if (piece.entry === undefined) return piece.text
        const { head, value, ending, name } = piece.entry
        if (!value.startsWith(VALUE_PREFIX)) return piece.text
        return `${head}${encrypter.decrypt(unpack(value.slice(VALUE_PREFIX.length)), `fct-env:${name}`)}${ending}`
      })
      .join('')
  } catch (error) {
    if (error instanceof FactoriaError && error.code === 'FCT_E118') throw error
    throw invalid('The encrypted env file could not be decrypted: the key is wrong or the file was modified.', error)
  }
}
