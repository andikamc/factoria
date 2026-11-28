import { HasherToken } from '@factoria-js/core'
import type { AppContext } from '@factoria-js/core'

/** The stream shapes the password readers need; `process.stdin` satisfies them. */
export interface PasswordInput {
  readonly isTTY?: boolean
  setRawMode?(mode: boolean): unknown
  setEncoding(encoding: BufferEncoding): unknown
  on(event: 'data', listener: (chunk: string | Buffer) => void): unknown
  on(event: 'end' | 'close', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  off(event: 'data', listener: (chunk: string | Buffer) => void): unknown
  resume(): unknown
  pause(): unknown
}

export const MIN_PASSWORD_LENGTH = 8

/**
 * Reads one line with echo off. Resolves with the typed text, or `undefined` on Ctrl+C. Raw mode is always
 * restored, and typed characters are never written to `output`.
 */
export function readHidden(input: PasswordInput, output: { write(chunk: string): unknown }, question: string): Promise<string | undefined> {
  output.write(question)
  input.setRawMode?.(true)
  input.setEncoding('utf8')
  let value = ''
  return new Promise<string | undefined>((resolve, reject) => {
    const finish = (result: string | undefined) => {
      input.off('data', onData)
      input.pause()
      input.setRawMode?.(false)
      output.write('\n')
      resolve(result)
    }
    const onData = (chunk: string | Buffer) => {
      try {
        for (const char of String(chunk)) {
          if (char === '\r' || char === '\n' || char === '\u0004') return finish(value)
          if (char === '\u0003') return finish(undefined)
          if (char === '\u007f' || char === '\b') value = value.slice(0, -1)
          else value += char
        }
      } catch (error) {
        input.off('data', onData)
        input.pause()
        input.setRawMode?.(false)
        reject(error)
      }
    }
    input.on('data', onData)
    input.resume()
  })
}

/** Reads all of stdin. One trailing `\n` or `\r\n` is removed; nothing else is changed. */
export function readStdin(input: PasswordInput): Promise<string> {
  input.setEncoding('utf8')
  return new Promise<string>((resolve, reject) => {
    let value = ''
    input.on('data', (chunk) => {
      value += String(chunk)
    })
    input.on('end', () => resolve(value.endsWith('\r\n') ? value.slice(0, -2) : value.endsWith('\n') ? value.slice(0, -1) : value))
    input.on('error', reject)
    input.resume()
  })
}

/** Declared flags of `fct auth:user`. There is deliberately no password flag. */
export const AUTH_USER_FLAGS = {
  email: { type: 'string', description: 'The new user\'s email address (required)' },
  name: { type: 'string', description: 'The new user\'s display name' },
  'password-stdin': { type: 'boolean', description: 'Read the password from stdin (one trailing newline is removed)' },
} as const

interface AuthUserContext {
  readonly flags: { readonly email?: string; readonly name?: string; readonly 'password-stdin': boolean }
  readonly output: { success(text: string): void; error(text: string): void; result(data: unknown): void }
  app(): Promise<AppContext>
}

/**
 * `fct auth:user --email <email> [--name <name>] [--password-stdin]`: creates a user through `auth({ users })`.
 * The password comes from stdin or from a hidden terminal prompt; it is never a flag, and never printed.
 */
export async function runAuthUser(context: AuthUserContext, stdin: PasswordInput, stdout: { write(chunk: string): unknown }): Promise<number> {
  const email = context.flags.email?.trim() ?? ''
  if (email === '') {
    context.output.error('Missing required flag: --email.')
    return 1
  }
  const passwordStdin = context.flags['password-stdin']
  if (!passwordStdin && stdin.isTTY !== true) {
    context.output.error('Pass the password on stdin with --password-stdin, or run in a terminal.')
    return 1
  }

  const app = await context.app()
  if (!app.container.has('auth.users')) {
    context.output.error('auth({ users }) needs a provider with create(): set `users` on auth() in factoria.config.ts.')
    return 1
  }
  const users = app.container.make('auth.users')
  if (typeof users.create !== 'function') {
    context.output.error('auth({ users }) needs a provider with create(): add create() to the provider you pass as `users`.')
    return 1
  }

  let password: string | undefined
  if (passwordStdin) {
    password = await readStdin(stdin)
  } else {
    const first = await readHidden(stdin, stdout, 'Password: ')
    if (first === undefined) return 130
    const second = await readHidden(stdin, stdout, 'Repeat password: ')
    if (second === undefined) return 130
    if (first !== second) {
      context.output.error('The passwords do not match. Nothing was created.')
      return 1
    }
    password = first
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    context.output.error(`The password must be at least ${MIN_PASSWORD_LENGTH} characters. Nothing was created.`)
    return 1
  }

  const hasher = app.container.make(HasherToken)
  const passwordHash = await hasher.make(password)
  const name = context.flags.name?.trim()
  const created = await users.create({ email, ...(name ? { name } : {}), passwordHash })
  context.output.success(`Created user ${String(created.id)}`)
  context.output.result({ id: created.id })
  return 0
}
