/**
 * Process helpers on `node:process`: environment reads, runtime detection, a required-variable read and a clean
 * signal handler that runs its cleanup once.
 */

/** Whether the process is running under a test runner (`node:test`). */
export function isTest(): boolean {
  return process.env.NODE_TEST_CONTEXT !== undefined || process.env.NODE_ENV === 'test'
}

/** Whether the app runs in production. */
export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production'
}

/**
 * Reads a required environment variable. Throws an `Error` naming the variable when it is absent or empty, so a
 * misconfigured deployment fails at boot with the name it needs rather than at the first request.
 */
export function requireEnv(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = env[name]
  if (value === undefined || value === '') throw new Error(`The environment variable ${name} is required but was not set.`)
  return value
}

/** Reads an optional environment variable, with a default for an absent or empty value. */
export function optionalEnv(name: string, fallback: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = env[name]
  return value === undefined || value === '' ? fallback : value
}

/**
 * Installs handlers for the given signals that run `cleanup` once and then exit with `exitCode`. A second signal
 * while cleanup runs exits immediately, so a wedged cleanup does not block a container from stopping. Returns a
 * function that removes the handlers.
 */
export function onShutdown(cleanup: () => Promise<void> | void, options: { readonly signals?: readonly NodeJS.Signals[]; readonly exitCode?: number } = {}): () => void {
  const signals = options.signals ?? ['SIGTERM', 'SIGINT']
  const exitCode = options.exitCode ?? 0
  let stopping = false
  const handlers = new Map<NodeJS.Signals, () => void>()
  const handler = (): void => {
    if (stopping) {
      process.exit(exitCode)
      return
    }
    stopping = true
    void Promise.resolve()
      .then(cleanup)
      .catch((error: unknown) => {
        console.error(error)
      })
      .finally(() => {
        process.exit(exitCode)
      })
  }
  for (const signal of signals) {
    handlers.set(signal, handler)
    process.on(signal, handler)
  }
  return () => {
    for (const [signal, listener] of handlers) process.off(signal, listener)
  }
}
