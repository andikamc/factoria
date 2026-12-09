/** One Server-Sent Events message: the `event` name (if any) and the joined `data` lines. */
export interface SseEvent {
  /** The `event:` field, or `undefined` for a plain message. */
  readonly event?: string
  /** The `data:` lines joined with `\n`. */
  readonly data: string
}

/**
 * Parses a Server-Sent Events byte stream into messages. Handles lines split across chunks, CRLF and CR line
 * endings, multi-line `data:`, comment lines (starting with `:`) and a final message without a blank line.
 */
export async function* parseSse(body: AsyncIterable<Uint8Array | string>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder()
  let buffer = ''
  let data: string[] = []
  let event: string | undefined
  let hasData = false

  const flush = function* (): Generator<SseEvent> {
    if (hasData) yield event === undefined ? { data: data.join('\n') } : { event, data: data.join('\n') }
    data = []
    event = undefined
    hasData = false
  }

  const handleLine = function* (line: string): Generator<SseEvent> {
    if (line === '') {
      yield* flush()
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') {
      data.push(value)
      hasData = true
    } else if (field === 'event') {
      event = value
    }
  }

  for await (const chunk of body) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let newline = findLineEnd(buffer)
    while (newline !== undefined) {
      const line = buffer.slice(0, newline.index)
      buffer = buffer.slice(newline.index + newline.length)
      yield* handleLine(line)
      newline = findLineEnd(buffer)
    }
  }
  buffer += decoder.decode()
  // A CR at the very end of the buffer may be the first half of a CRLF; the stream has ended, so it is a line end.
  if (buffer.length > 0) {
    for (const line of buffer.split(/\r\n|\r|\n/)) yield* handleLine(line)
  }
  yield* flush()
}

/** Finds the first complete line end. A lone trailing CR is left for the next chunk (it may start a CRLF). */
function findLineEnd(buffer: string): { index: number; length: number } | undefined {
  for (let index = 0; index < buffer.length; index++) {
    const char = buffer[index]
    if (char === '\n') return { index, length: 1 }
    if (char === '\r') {
      if (index + 1 === buffer.length) return undefined
      return { index, length: buffer[index + 1] === '\n' ? 2 : 1 }
    }
  }
  return undefined
}
