import { existsSync } from '@factoria-js/support/fs'
import { readFile, writeFile } from '@factoria-js/support/fs/promises'
import { resolve } from 'node:path'
import { isFactoriaError } from '@factoria-js/core'
import type { Command, CommandContext } from '@factoria-js/console'
import { decryptEnv, encryptEnv, generateEnvKey } from './crypt.ts'

export const ENV_KEY_NAME = 'FACTORIA_ENV_KEY'

const encryptFlags = {
  file: { type: 'string', description: 'Plain env file to encrypt', default: '.env' },
  out: { type: 'string', description: 'Where to write the encrypted file', default: '.env.encrypted' },
  readable: { type: 'boolean', description: 'Keep NAME= visible and encrypt each value' },
  force: { type: 'boolean', description: 'Overwrite the output file if it exists' },
} as const

const decryptFlags = {
  file: { type: 'string', description: 'Encrypted env file', default: '.env.encrypted' },
  out: { type: 'string', description: 'Where to write the plain env file', default: '.env' },
  force: { type: 'boolean', description: 'Overwrite the output file if it exists' },
} as const

function fail(context: CommandContext, message: string, code?: string): number {
  context.output.error(message)
  context.output.result({ error: { ...(code === undefined ? {} : { code }), message } })
  return 1
}

async function readInput(context: CommandContext, name: string): Promise<{ path: string; text: string } | number> {
  const path = resolve(context.cwd, name)
  try {
    return { path, text: await readFile(path, 'utf8') }
  } catch {
    return fail(context, `Cannot read ${name}: the file does not exist or is not readable.`)
  }
}

/** The `fct env:encrypt` command. The key comes from `FACTORIA_ENV_KEY`; when it is missing one is generated and printed once. */
export const envEncryptCommand: Command<typeof encryptFlags> = {
  kind: 'command',
  name: 'env:encrypt',
  description: 'Encrypt an env file with FACTORIA_ENV_KEY',
  definition: {
    description: 'Encrypt .env into .env.encrypted (whole file, or --readable to keep names visible)',
    flags: encryptFlags,
    async run(context) {
      const input = await readInput(context, context.flags.file)
      if (typeof input === 'number') return input
      const out = resolve(context.cwd, context.flags.out)
      if (existsSync(out) && context.flags.force !== true) return fail(context, `${context.flags.out} already exists. Use --force to overwrite it.`)

      const existing = context.env[ENV_KEY_NAME]
      const generated = existing === undefined || existing === '' ? generateEnvKey() : undefined
      const key = generated ?? existing
      try {
        const encrypted = encryptEnv(input.text, key, { readable: context.flags.readable === true })
        await writeFile(out, encrypted, { encoding: 'utf8', mode: 0o600 })
      } catch (error) {
        if (isFactoriaError(error)) return fail(context, error.message, error.code)
        throw error
      }
      context.output.success(`Encrypted ${context.flags.file} → ${context.flags.out}${context.flags.readable === true ? ' (readable names)' : ''}.`)
      if (generated !== undefined) {
        context.output.warn(`${ENV_KEY_NAME} was not set, so a key was generated. It is shown only now: store it safely (a password manager or your CI secrets).`)
        context.output.line(`${ENV_KEY_NAME}=${generated}`)
      }
      context.output.result({ file: context.flags.out, readable: context.flags.readable === true, ...(generated === undefined ? {} : { generatedKey: generated }) })
      return 0
    },
  },
}

/** The `fct env:decrypt` command. */
export const envDecryptCommand: Command<typeof decryptFlags> = {
  kind: 'command',
  name: 'env:decrypt',
  description: 'Decrypt an encrypted env file with FACTORIA_ENV_KEY',
  definition: {
    description: 'Decrypt .env.encrypted back into .env, byte for byte',
    flags: decryptFlags,
    async run(context) {
      const input = await readInput(context, context.flags.file)
      if (typeof input === 'number') return input
      const out = resolve(context.cwd, context.flags.out)
      if (existsSync(out) && context.flags.force !== true) return fail(context, `${context.flags.out} already exists. Use --force to overwrite it.`)
      try {
        const plain = decryptEnv(input.text, context.env[ENV_KEY_NAME])
        await writeFile(out, plain, { encoding: 'utf8', mode: 0o600 })
      } catch (error) {
        if (isFactoriaError(error)) return fail(context, error.message, error.code)
        throw error
      }
      context.output.success(`Decrypted ${context.flags.file} → ${context.flags.out}.`)
      context.output.result({ file: context.flags.out })
      return 0
    },
  },
}
