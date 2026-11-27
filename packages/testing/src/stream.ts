/** Options for {@link readStreamUntil}. */
export interface ReadStreamOptions {
  /** Maximum time to wait for a match in milliseconds. Default `2000`. */
  readonly timeoutMs?: number
}

const EXCERPT_LIMIT = 200

function excerpt(text: string): string {
  return text.length > EXCERPT_LIMIT ? `${text.slice(0, EXCERPT_LIMIT)}…` : text
}

function matches(text: string, match: string | RegExp): boolean {
  if (typeof match === 'string') return text.includes(match)
  if (match.global || match.sticky) match.lastIndex = 0
  return match.test(text)
}

/**
 * Reads a streamed `Response` (for example SSE from `testApp.http.stream()`) chunk by chunk until
 * the accumulated UTF-8 text matches `match`, cancels the remainder of the stream, and returns
 * the text read so far. Rejects on timeout, stream error, or EOF before a match.
 */
export async function readStreamUntil(
  response: Response,
  match: string | RegExp,
  options: ReadStreamOptions = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 2000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('readStreamUntil: timeoutMs must be a positive finite number')
  }
  if (response.body === null) {
    if (matches('', match)) return ''
    throw new Error(`readStreamUntil: response has no body (status ${response.status})`)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let accumulated = ''
  let timer: NodeJS.Timeout | undefined

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      void reader.cancel('readStreamUntil timeout').catch(() => undefined)
      reject(new Error(`readStreamUntil: timed out after ${timeoutMs} ms waiting for ${String(match)}. Received: ${excerpt(accumulated)}`))
    }, timeoutMs)
    timer.unref()
  })

  const readLoop = (async (): Promise<string> => {
    for (;;) {
      const step = await reader.read()
      if (step.done) {
        accumulated += decoder.decode()
        if (matches(accumulated, match)) return accumulated
        throw new Error(`readStreamUntil: stream ended before matching ${String(match)}. Received: ${excerpt(accumulated)}`)
      }
      accumulated += decoder.decode(step.value, { stream: true })
      if (matches(accumulated, match)) return accumulated
    }
  })()

  try {
    return await Promise.race([readLoop, timeoutPromise])
  } finally {
    clearTimeout(timer)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
