import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { after, describe, it } from 'node:test'
import { runProcess, stopProcessTree } from '../src/process.ts'

const posix = { skip: process.platform === 'win32' ? 'POSIX process groups only' : false }
const sandbox = mkdtempSync(join(tmpdir(), 'support-process-'))
after(() => rmSync(sandbox, { recursive: true, force: true }))

const node = process.execPath
const forever = 'setInterval(() => {}, 1000)'

/** True while the pid exists. EPERM means it exists but is not ours to signal. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Polls `check` until it returns true or `ms` passes. */
async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const until = performance.now() + ms
  while (performance.now() < until) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return check()
}

/** A detached Node child that the test stops itself. */
function spawnForever(): ChildProcess {
  return spawn(node, ['-e', forever], { detached: process.platform !== 'win32', stdio: 'ignore' })
}

describe('runProcess', () => {
  it('captures stdout and stderr and reports a zero exit', async () => {
    const result = await runProcess(node, ['-e', 'process.stdout.write("out"); process.stderr.write("err")'])
    assert.equal(result.code, 0)
    assert.equal(result.signal, null)
    assert.equal(result.stdout, 'out')
    assert.equal(result.stderr, 'err')
    assert.equal(result.timedOut, false)
    assert.equal(result.truncated, false)
    assert.ok(result.durationMs > 0)
  })

  it('returns a Buffer when encoding is buffer', async () => {
    const result = await runProcess(node, ['-e', 'process.stdout.write("hi")'], { encoding: 'buffer' })
    assert.ok(Buffer.isBuffer(result.stdout))
    assert.equal(result.stdout.toString('utf8'), 'hi')
  })

  it('resolves a non-zero exit instead of rejecting', async () => {
    const result = await runProcess(node, ['-e', 'process.exit(7)'])
    assert.equal(result.code, 7)
    assert.equal(result.signal, null)
  })

  it('rejects with ENOENT when the executable does not exist', async () => {
    await assert.rejects(runProcess(join(sandbox, 'no-such-binary'), []), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
  })

  it('writes input to stdin and closes it', async () => {
    const script =
      'let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => process.stdout.write(s.toUpperCase()))'
    const result = await runProcess(node, ['-e', script], { input: 'piped text' })
    assert.equal(result.stdout, 'PIPED TEXT')
  })

  it('does not capture stdout when it is ignored', async () => {
    const result = await runProcess(node, ['-e', 'process.stdout.write("hidden")'], { stdout: 'ignore' })
    assert.equal(result.stdout, '')
  })

  it('kills the child on timeout and reports timedOut', async () => {
    const result = await runProcess(node, ['-e', forever], { timeoutMs: 200, killGraceMs: 100 })
    assert.equal(result.timedOut, true)
    assert.notEqual(result.signal, null)
    assert.ok(result.durationMs < 5000)
  })

  it('SIGKILLs a child that ignores SIGTERM after killGraceMs', posix, async () => {
    const script = 'process.on("SIGTERM", () => {}); ' + forever
    const result = await runProcess(node, ['-e', script], { timeoutMs: 500, killGraceMs: 100 })
    assert.equal(result.timedOut, true)
    assert.equal(result.signal, 'SIGKILL')
  })

  it('stops the whole process tree on timeout, including a grandchild', posix, async () => {
    const pidFile = join(sandbox, 'grandchild.pid')
    const grandchild = `require("node:fs").writeFileSync(process.argv[1], String(process.pid)); ${forever}`
    const parent =
      'const { spawn } = require("node:child_process"); ' +
      `spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}, process.argv[1]], { stdio: "ignore" }); ` +
      forever
    const result = await runProcess(node, ['-e', parent, pidFile], { timeoutMs: 2000, killGraceMs: 200 })
    assert.equal(result.timedOut, true)
    assert.ok(await waitFor(() => existsSync(pidFile), 1000), 'grandchild wrote its pid')
    const pid = Number(readFileSync(pidFile, 'utf8'))
    assert.ok(await waitFor(() => !alive(pid), 2000), 'grandchild is gone after the tree was stopped')
  })

  it('truncates captured output at maxOutputBytes and stops the process', async () => {
    const script = 'const chunk = "x".repeat(65536); setInterval(() => process.stdout.write(chunk), 0)'
    const result = await runProcess(node, ['-e', script], { maxOutputBytes: 1000, timeoutMs: 10_000 })
    assert.equal(result.truncated, true)
    assert.equal(result.timedOut, false)
    assert.equal(typeof result.stdout, 'string')
    assert.equal((result.stdout as string).length, 1000)
    assert.ok(result.durationMs < 5000)
  })

  it('rejects with the abort reason and stops the child', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled by test')
    let spawned: ChildProcess | undefined
    const timer = setTimeout(() => controller.abort(reason), 100)
    try {
      await assert.rejects(
        runProcess(node, ['-e', forever], {
          signal: controller.signal,
          killGraceMs: 100,
          onSpawn: (child) => {
            spawned = child
          },
        }),
        (error: unknown) => error === reason,
      )
    } finally {
      clearTimeout(timer)
    }
    assert.ok(spawned !== undefined)
    assert.equal(spawned.signalCode, 'SIGTERM')
  })

  it('rejects immediately when the signal is already aborted', async () => {
    const controller = new AbortController()
    const reason = new Error('already gone')
    controller.abort(reason)
    await assert.rejects(runProcess(node, ['-e', forever], { signal: controller.signal }), (error: unknown) => error === reason)
  })

  it('does not hang when a grandchild keeps the output pipe open', posix, async () => {
    const pidFile = join(sandbox, 'holder.pid')
    const holder = `require("node:fs").writeFileSync(process.argv[1], String(process.pid)); ${forever}`
    const parent =
      'const { spawn } = require("node:child_process"); ' +
      `const c = spawn(process.execPath, ["-e", ${JSON.stringify(holder)}, process.argv[1]], { stdio: ["ignore", "inherit", "ignore"] }); ` +
      'c.unref()'
    try {
      const result = await runProcess(node, ['-e', parent, pidFile], { timeoutMs: 10_000 })
      assert.equal(result.code, 0)
      assert.equal(result.timedOut, false)
      assert.ok(result.durationMs < 2000, `returned in ${result.durationMs} ms`)
    } finally {
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, 'utf8'))
        if (alive(pid)) process.kill(pid, 'SIGKILL')
      }
    }
  })

  it('rejects an options object that contains shell', async () => {
    await assert.rejects(runProcess(node, ['-e', '0'], { shell: true } as never), TypeError)
  })

  it('opens extra pipes and exposes them through onSpawn', posix, async () => {
    const script = 'require("node:fs").writeSync(3, "from-fd3")'
    let stdioLength = 0
    let received = ''
    let readEnd: Promise<void> | undefined
    const result = await runProcess(node, ['-e', script], {
      extraPipes: 2,
      onSpawn: (child) => {
        stdioLength = child.stdio.length
        const pipe = child.stdio[3] as Readable
        // Attach now, at spawn: a listener added after the run resolves can miss the end of the stream.
        readEnd = new Promise<void>((resolve) => {
          pipe.on('data', (chunk: Buffer) => {
            received += chunk.toString('utf8')
          })
          pipe.once('end', resolve)
        })
      },
    })
    assert.equal(result.code, 0)
    assert.equal(stdioLength, 5)
    assert.ok(readEnd !== undefined)
    await readEnd
    assert.equal(received, 'from-fd3')
  })

  it('keeps no timer alive after a run with long timeouts', async () => {
    // A leaked 60 s timer would hold the child process open until the 15 s spawnSync timeout kills it.
    const moduleUrl = pathToFileURL(join(import.meta.dirname, '..', 'src', 'process.ts')).href
    const script =
      `const { runProcess } = await import(${JSON.stringify(moduleUrl)}); ` +
      'const r = await runProcess(process.execPath, ["-e", "0"], { timeoutMs: 60000, killGraceMs: 60000 }); ' +
      'if (r.code !== 0) throw new Error("bad exit")'
    const started = performance.now()
    const run = spawnSync(node, ['--input-type=module', '-e', script], { timeout: 15_000 })
    const elapsed = performance.now() - started
    assert.equal(run.signal, null, 'child was not killed by the test timeout')
    assert.equal(run.status, 0, String(run.stderr))
    assert.ok(elapsed < 10_000, `child exited in ${Math.round(elapsed)} ms`)
  })
})

describe('stopProcessTree', () => {
  it('stops a long-lived child and resolves after it exits', posix, async () => {
    const child = spawnForever()
    await stopProcessTree(child, { killGraceMs: 500 })
    assert.equal(child.signalCode, 'SIGTERM')
  })

  it('resolves at once for a child that already exited', async () => {
    const child = spawn(node, ['-e', '0'], { stdio: 'ignore' })
    await new Promise((resolve) => child.once('exit', resolve))
    await stopProcessTree(child)
  })

  it('rejects a negative killGraceMs', async () => {
    const child = spawnForever()
    try {
      await assert.rejects(stopProcessTree(child, { killGraceMs: -1 }), (error: NodeJS.ErrnoException) => error.code === 'ERR_INVALID_ARG_VALUE')
    } finally {
      child.kill('SIGKILL')
    }
  })
})
