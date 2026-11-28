import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { after, afterEach, describe, it } from 'node:test'
import { database, sqlite } from '@factoria-js/database'
import { createKernel } from '../src/kernel.ts'
import { setReplStreams } from '../src/commands/repl.ts'
import { capture, makeProject, removeProjects, waitFor } from './helpers.ts'

const dirs: string[] = []
after(() => removeProjects(dirs))

describe('fct repl', () => {
  afterEach(() => void setReplStreams(undefined))

  it('boots the app, exposes app, container and db, runs a model query and shuts the app down on .exit', async () => {
    const dir = makeProject('repl')
    dirs.push(dir)
    const input = new PassThrough()
    const output = new PassThrough()
    let screen = ''
    output.on('data', (chunk: Buffer) => void (screen += chunk.toString()))
    setReplStreams({ input, output })

    const config = {
      name: 'repl-app',
      plugins: [database({ default: 'main', connections: { main: sqlite({ file: resolve(dir, 'repl.db') }) } })],
    }
    const stdout = capture()
    const run = createKernel({ cwd: dir, stdout, stderr: capture(), loadConfig: async () => config }).run(['repl'])
    // Bounded: if the REPL never exits, the test fails on the timeout instead of hanging.
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`repl did not finish:\n${screen}`)), 20_000).unref())
    try {
      const send = async (line: string, expected: RegExp): Promise<void> => {
        const from = screen.length
        input.write(`${line}\n`)
        await waitFor(() => expected.test(screen.slice(from)), 10_000, `output for ${line}`)
      }
      await waitFor(() => screen.includes('fct> '), 10_000, 'prompt')

      await send(`await db.rawQuery('create table t (id integer primary key)')`, /\n?fct> /)
      await send(`await db.from('t').insert([{ id: 1 }, { id: 2 }, { id: 3 }])`, /fct> /)
      await send(`await db.from('t').count()`, /\b3\b/)
      await send(`typeof app.container === 'object' && container === app.container`, /true/)
      await send(`app.name`, /'repl-app'/)

      input.write('.exit\n')
      await Promise.race([run, timeout])
      assert.equal(await run, 0)
      assert.match(stdout.output, /Factoria REPL/)
    } finally {
      input.end()
      await Promise.race([run.catch(() => 0), new Promise((resolveWait) => setTimeout(resolveWait, 5000).unref())])
    }
  })
})
