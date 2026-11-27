/** Options for {@link waitFor}. */
export interface WaitForOptions {
  /** Maximum time to wait in milliseconds before rejecting. Default `1000`. */
  readonly timeoutMs?: number
  /** Polling interval in milliseconds. Default `10`. */
  readonly intervalMs?: number
  /** Error message used when the timeout expires. */
  readonly message?: string | (() => string)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Polls `condition` every `intervalMs` (default 10 ms) until it returns a value other than
 * `false`, `null`, or `undefined`, then resolves with that value. Rejects after `timeoutMs`
 * (default 1000 ms). Errors thrown by `condition` are retried until the timeout expires and
 * attached as `cause` on the timeout error.
 */
export async function waitFor<T>(
  condition: () => T | Promise<T>,
  options: WaitForOptions = {},
): Promise<Exclude<T, false | null | undefined>> {
  const timeoutMs = options.timeoutMs ?? 1000
  const intervalMs = options.intervalMs ?? 10
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('waitFor: timeoutMs must be a positive finite number')
  }
  if (!Number.isFinite(intervalMs) || intervalMs < 0) {
    throw new RangeError('waitFor: intervalMs must be a non-negative finite number')
  }

  const deadline = Date.now() + timeoutMs
  let lastError: unknown

  for (;;) {
    try {
      const value = await condition()
      if (value !== false && value !== null && value !== undefined) {
        return value as Exclude<T, false | null | undefined>
      }
      lastError = undefined
    } catch (error) {
      lastError = error
    }

    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      const detail = typeof options.message === 'function' ? options.message() : options.message
      const message = detail ?? `waitFor: condition not met within ${timeoutMs} ms`
      throw lastError === undefined ? new Error(message) : new Error(message, { cause: lastError })
    }
    await sleep(Math.min(intervalMs, remaining))
  }
}
