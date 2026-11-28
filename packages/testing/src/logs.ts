import { createLogger } from '@factoria-js/core'
import type { LogLevel } from '@factoria-js/core'
import type { LogCapture, LogRecord } from './contracts.ts'

/** A logger that records each JSON line it writes, parsed, instead of printing it. Default level `debug`. */
export function captureLogs(level: LogLevel | 'silent' = 'debug'): LogCapture {
  const records: LogRecord[] = []
  const waiters = new Set<() => void>()
  const find = (wanted: LogLevel, text?: string): readonly LogRecord[] =>
    records.filter((record) => record.level === wanted && (text === undefined || record.msg.includes(text)))
  const logger = createLogger({
    level,
    destination: {
      write: (line) => {
        records.push(JSON.parse(line) as LogRecord)
        for (const wake of waiters) wake()
      },
    },
  })
  return {
    records,
    logger,
    find,
    waitFor(wanted, text, options = {}) {
      const timeoutMs = options.timeoutMs ?? 2000
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('waitFor: timeoutMs must be a positive finite number')
      const [first] = find(wanted, text)
      if (first !== undefined) return Promise.resolve(first)
      return new Promise((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined
        const wake = (): void => {
          const [match] = find(wanted, text)
          if (match === undefined) return
          waiters.delete(wake)
          clearTimeout(timer)
          resolve(match)
        }
        waiters.add(wake)
        timer = setTimeout(() => {
          waiters.delete(wake)
          reject(new Error(`waitFor: no ${wanted} log${text === undefined ? '' : ` containing "${text}"`} within ${timeoutMs} ms`))
        }, timeoutMs)
        timer.unref()
      })
    },
    clear: () => {
      records.length = 0
    },
  }
}
