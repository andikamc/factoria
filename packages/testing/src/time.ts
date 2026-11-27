import { mock } from 'node:test'
import type { FakeTime, FakeTimeOptions } from './contracts.ts'

const DEFAULT_NOW = '2026-01-01T00:00:00.000Z'
const DEFAULT_APIS = ['setTimeout', 'setInterval', 'setImmediate', 'Date'] as const
const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const
const DURATION = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/

function toMilliseconds(value: Date | number | string): number {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : new Date(value).getTime()
  if (!Number.isFinite(ms)) throw new TypeError(`fakeTime: invalid time ${inspectInput(value)}`)
  return ms
}

function toDuration(by: number | string): number {
  if (typeof by === 'number') {
    if (!Number.isFinite(by) || by < 0) throw new TypeError(`fakeTime.advance: invalid duration ${inspectInput(by)}; use a non-negative number of ms`)
    return by
  }
  const match = DURATION.exec(by)
  if (match === null) {
    throw new TypeError(`fakeTime.advance: invalid duration ${inspectInput(by)}; use a number of ms or '<n>ms|s|m|h|d', e.g. '15m'`)
  }
  return Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS]
}

const inspectInput = (value: unknown): string => (typeof value === 'string' ? JSON.stringify(value) : String(value))

/**
 * Fakes timers and the clock on `node:test` `mock.timers` (or `options.mock.timers`, e.g. `t.mock.timers`).
 * Starts at `2026-01-01T00:00:00.000Z` unless `now` is given. Use `using` or call `restore()`.
 */
export function fakeTime(options: FakeTimeOptions = {}): FakeTime {
  const timers = options.mock?.timers ?? mock.timers
  timers.enable({ apis: options.apis ?? DEFAULT_APIS, now: toMilliseconds(options.now ?? DEFAULT_NOW) })
  let restored = false
  const restore = (): void => {
    if (restored) return
    restored = true
    timers.reset()
  }
  return {
    now: () => new Date(Date.now()),
    advance: (by) => timers.tick(toDuration(by)),
    set: (to) => timers.setTime(toMilliseconds(to)),
    runAll: () => timers.runAll(),
    restore,
    [Symbol.dispose]: restore,
  }
}
