import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { createOutput, detectAgent } from '../src/index.ts'

function createCapture() {
  let buf = ''
  return {
    write(chunk: string) {
      buf += chunk
    },
    get output() {
      return buf
    },
    clear() {
      buf = ''
    },
  }
}

describe('Agent detection and Output', () => {
  it('detects agent from designated environment variables', () => {
    assert.equal(detectAgent({ CLAUDECODE: '1' }), true)
    assert.equal(detectAgent({ CLAUDE_CODE: '1' }), true)
    assert.equal(detectAgent({ CURSOR_AGENT: 'true' }), true)
    assert.equal(detectAgent({ CODEX_SANDBOX: '1' }), true)
    assert.equal(detectAgent({ GEMINI_CLI: '1' }), true)
    assert.equal(detectAgent({ AIDER: '1' }), true)
    assert.equal(detectAgent({ NEURON_AGENT: '1' }), true)
    assert.equal(detectAgent({ AI_AGENT: '1' }), true)
  })

  it('detects agent from CI-less non-TTY with TERM=dumb', () => {
    assert.equal(detectAgent({ TERM: 'dumb' }, { isTTY: false }), true)
    // If CI is active, it is not considered an interactive agent
    assert.equal(detectAgent({ TERM: 'dumb', CI: 'true' }, { isTTY: false }), false)
    // If TTY is active, it is not dumb terminal
    assert.equal(detectAgent({ TERM: 'dumb' }, { isTTY: true }), false)
  })

  it('condenses table to key=value lines when agent is true', () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const out = createOutput({
      agent: true,
      stdout,
      stderr,
    })

    assert.equal(out.agent, true)
    assert.equal(out.color, false)

    out.table([
      { name: 'app', status: 'ready' },
      { name: 'worker', status: 'idle' },
    ])

    const lines = stdout.output.trim().split('\n')
    assert.equal(lines[0], 'name=app status=ready')
    assert.equal(lines[1], 'name=worker status=idle')
  })

  it('renders standard table when agent is false', () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const out = createOutput({
      agent: false,
      color: false,
      stdout,
      stderr,
    })

    out.table([
      { colA: 'foo', colB: 'bar' },
      { colA: 'hello', colB: 'world' },
    ])

    assert.match(stdout.output, /colA\s+colB/)
    assert.match(stdout.output, /----/)
    assert.match(stdout.output, /foo\s+bar/)
    assert.match(stdout.output, /hello\s+world/)
  })

  it('suppresses human output in --json mode and flushes JSON result', () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const out = createOutput({
      json: true,
      stdout,
      stderr,
    })

    out.line('human line')
    out.success('human success')
    out.warn('human warn')
    out.table([{ a: 'b' }])

    assert.equal(stdout.output, '')

    out.result({ answer: 42 })
    out.flush()

    const parsed = JSON.parse(stdout.output)
    assert.deepEqual(parsed, { answer: 42 })
  })

  it('always routes error to stderr', () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const out = createOutput({
      stdout,
      stderr,
    })

    out.error('something went wrong')
    assert.equal(stdout.output, '')
    assert.equal(stderr.output.trim(), 'something went wrong')
  })
})
