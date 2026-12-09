import { FactoriaError } from '@factoria-js/core'
import type { AiConfig, ProviderHttp } from './contracts.ts'

/** Options for one request made by `createHttp`. */
interface HttpSettings {
  /** Provider name, reported in error meta. */
  readonly provider: string
  /** API key. It is removed from every error message and never placed in a URL by this module. */
  readonly secret: string
  /** Fetch implementation, injected for tests. */
  readonly fetch: typeof globalThis.fetch
  /** Timeout per attempt, in milliseconds. */
  readonly timeoutMs: number
  /** Retries after a 429 or 5xx response. */
  readonly retries: number
}

/** Creates the HTTP capability for one provider. */
export function createHttp(provider: string, secret: string, config: Pick<AiConfig, 'fetch' | 'timeoutMs' | 'retries'>): ProviderHttp {
  const settings: HttpSettings = {
    provider,
    secret,
    fetch: config.fetch ?? globalThis.fetch,
    timeoutMs: config.timeoutMs ?? 60_000,
    retries: config.retries ?? 2,
  }
  return {
    secret,
    post: (url, body, options = {}) => postWithRetries(settings, url, body, options),
  }
}

/** Sends a JSON POST, retrying 429 and 5xx responses with backoff. Errors never contain the key. */
async function postWithRetries(
  settings: HttpSettings,
  url: string,
  body: unknown,
  options: { readonly headers?: Readonly<Record<string, string>>; readonly signal?: AbortSignal },
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const signal = options.signal === undefined
      ? AbortSignal.timeout(settings.timeoutMs)
      : AbortSignal.any([options.signal, AbortSignal.timeout(settings.timeoutMs)])
    let response: Response
    try {
      response = await settings.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...options.headers },
        body: JSON.stringify(body),
        signal,
      })
    } catch (error) {
      throw toError(settings, error, 'request failed')
    }
    if (response.ok) return response
    if ((response.status === 429 || response.status >= 500) && attempt < settings.retries) {
      await sleep(retryDelayMs(response, attempt), options.signal)
      continue
    }
    throw await httpError(settings, response)
  }
}

/** Builds the FCT_E158 error for a failed response, with the provider's error type when it sent one. */
async function httpError(settings: HttpSettings, response: Response): Promise<FactoriaError> {
  const text = await response.text().catch(() => '')
  const type = providerErrorType(text)
  const message = redact(settings, `${settings.provider} responded ${response.status}${type === undefined ? '' : ` (${type})`}`)
  return new FactoriaError('FCT_E158', message, {
    meta: { provider: settings.provider, status: response.status, ...(type === undefined ? {} : { type }) },
  })
}

/** Wraps a network or timeout failure. The original message is redacted before it is kept. */
function toError(settings: HttpSettings, error: unknown, reason: string): FactoriaError {
  const detail = error instanceof Error ? error.message : String(error)
  return new FactoriaError('FCT_E158', redact(settings, `${settings.provider} ${reason}: ${detail}`), {
    meta: { provider: settings.provider },
  })
}

/** Reads `error.type` from a JSON error body, if there is one. */
function providerErrorType(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const error = (parsed as { error?: unknown }).error
    if (typeof error !== 'object' || error === null) return undefined
    const type = (error as { type?: unknown }).type
    return typeof type === 'string' ? type : undefined
  } catch {
    return undefined
  }
}

/** Delay before the next attempt: `Retry-After` in seconds when sent, otherwise exponential backoff. */
function retryDelayMs(response: Response, attempt: number): number {
  const header = response.headers.get('retry-after')
  if (header !== null) {
    const seconds = Number(header)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
    const date = Date.parse(header)
    if (!Number.isNaN(date)) return Math.max(0, date - Date.now())
  }
  return 500 * 2 ** attempt
}

/** Sleeps, rejecting early when the caller aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Removes every occurrence of the key from a message. */
export function redact(settings: { readonly secret: string }, message: string): string {
  return settings.secret === '' ? message : message.split(settings.secret).join('[redacted]')
}
