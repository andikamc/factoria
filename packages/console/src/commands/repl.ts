import { start } from 'node:repl'
import type { Readable, Writable } from 'node:stream'
import { defineCommand } from '../command.ts'

/** Streams the REPL reads and writes; replaced in tests (default: the terminal). */
export interface ReplStreams {
  readonly input: Readable
  readonly output: Writable
}

let streams: ReplStreams | undefined

/** @internal Test hook: drive the REPL from streams instead of the terminal. Returns the previous value. */
export function setReplStreams(next: ReplStreams | undefined): ReplStreams | undefined {
  const previous = streams
  streams = next
  return previous
}

/** `db` is bound by `@factoria-js/database`, which this package does not depend on: look it up by name. */
interface LooseContainer {
  has(token: string): boolean
  make(token: string): unknown
}

export const replCommand = defineCommand('repl', {
  description: 'Open a REPL with the booted app: app, container and db (when @factoria-js/database is installed)',
  async run({ app, output }) {
    const booted = await app()
    const container = booted.container as unknown as LooseContainer
    const hasDb = container.has('db')
    const server = start({
      prompt: 'fct> ',
      useGlobal: false,
      ...(streams === undefined ? {} : { input: streams.input, output: streams.output, terminal: false }),
    })
    server.context.app = booted
    server.context.container = booted.container
    if (hasDb) server.context.db = container.make('db')
    output.line(`Factoria REPL. Variables: app, container${hasDb ? ', db' : ''}. Top-level await works. .exit leaves.`)

    // `.exit`, Ctrl+D and end of input all close the REPL; the kernel then shuts the app down.
    await new Promise<void>((resolveExit) => server.once('exit', () => resolveExit()))
    return 0
  },
})
