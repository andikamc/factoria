// Compile-time checks: `tsc` fails when a `@ts-expect-error` line stops being an error.
// The function is never executed; node:test only needs the file to load.
import { describe, it } from 'node:test'
import './augment.ts'
import { EventEmitter, config, createApp, createHookRegistry, defineConfig } from '../src/index.ts'

function compileTimeChecks(): void {
  // typed config paths
  const name: string = config('app.name')
  const max: number = config('database.pool.max')
  const nested: { max: number } = config('database.pool')
  // @ts-expect-error unknown top-level path
  config('nope')
  // @ts-expect-error unknown nested path
  config('database.pool.min')
  // @ts-expect-error value type is number, not string
  const wrong: string = config('database.pool.max')

  // typed events
  const emitter = new EventEmitter()
  emitter.on('user:created', (payload) => {
    void payload.id.toUpperCase()
  })
  void emitter.emit('user:created', { id: '1' })
  // @ts-expect-error unknown event name
  emitter.on('user:unknown', () => undefined)
  // @ts-expect-error unknown event name on emit
  void emitter.emit('nope', {})
  // @ts-expect-error payload shape mismatch
  void emitter.emit('user:created', { id: 1 })

  // Hooks: augmented hook is typed, unknown hook is not accepted
  const hooks = createHookRegistry()
  hooks.on('audit:recorded', (entry) => {
    void entry.action.length
  })
  // @ts-expect-error unknown hook
  hooks.on('audit:missing', () => undefined)

  // defineConfig keeps FactoriaConfig strict
  defineConfig({ name: 'demo', shutdownTimeout: 5 })
  // @ts-expect-error unknown option
  defineConfig({ nope: true })

  void [name, max, nested, wrong, createApp]
}

describe('compile-time checks', () => {
  it('are verified by tsc (see @ts-expect-error lines)', () => {
    void compileTimeChecks
  })
})
