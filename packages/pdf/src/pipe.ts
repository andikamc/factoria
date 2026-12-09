import type { Readable, Writable } from 'node:stream'

/** A DevTools protocol event. `sessionId` is set when the event belongs to an attached page. */
export interface DevToolsEvent {
  readonly method: string
  readonly params: unknown
  readonly sessionId?: string
}

interface PendingRequest {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

/**
 * Minimal Chrome DevTools Protocol client over `--remote-debugging-pipe`.
 * Every message is JSON followed by a NUL byte, in both directions. Framing follows Puppeteer's
 * PipeTransport (Apache-2.0): https://raw.githubusercontent.com/puppeteer/puppeteer/main/packages/puppeteer-core/src/node/PipeTransport.ts
 */
export class DevToolsPipe {
  readonly #write: Writable
  readonly #pending = new Map<number, PendingRequest>()
  readonly #listeners = new Set<(event: DevToolsEvent) => void>()
  #nextId = 1
  #buffer: Buffer = Buffer.alloc(0)
  #closed = false

  /**
   * @param write Chrome's fd 3 — the side Chrome reads commands from.
   * @param read Chrome's fd 4 — the side Chrome writes responses and events to.
   */
  constructor(write: Writable, read: Readable) {
    this.#write = write
    read.on('data', (chunk: Buffer) => this.#receive(chunk))
    read.on('error', error => this.#fail(error))
    read.on('close', () => this.#fail(new Error('The DevTools pipe closed.')))
    write.on('error', error => this.#fail(error))
  }

  /**
   * Sends one protocol command and resolves with its result.
   *
   * @throws {Error} When the browser answers with an error, or the pipe is closed.
   */
  send<T = unknown>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    if (this.#closed) return Promise.reject(new Error('The DevTools pipe is closed.'))
    const id = this.#nextId++
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { method, resolve: value => resolve(value as T), reject })
      this.#write.write(`${JSON.stringify({ id, method, params, sessionId })}\0`)
    })
  }

  /**
   * Subscribes to protocol events.
   *
   * @returns A function that removes the subscription.
   */
  onEvent(listener: (event: DevToolsEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  /** Closes the pipe and rejects every pending request. */
  close(): void {
    this.#fail(new Error('The DevTools pipe was closed.'))
  }

  #receive(chunk: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, chunk])
    try {
      let end = this.#buffer.indexOf(0)
      while (end !== -1) {
        const raw = this.#buffer.subarray(0, end).toString('utf8')
        this.#buffer = this.#buffer.subarray(end + 1)
        this.#dispatch(JSON.parse(raw) as Record<string, unknown>)
        end = this.#buffer.indexOf(0)
      }
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)))
    }
  }

  #dispatch(message: Record<string, unknown>): void {
    if (typeof message.id === 'number') {
      const pending = this.#pending.get(message.id)
      if (pending === undefined) return
      this.#pending.delete(message.id)
      const error = message.error as { message?: string } | undefined
      if (error !== undefined) {
        pending.reject(new Error(`${pending.method} failed: ${error.message ?? 'unknown error'}`))
      } else {
        pending.resolve(message.result)
      }
      return
    }
    if (typeof message.method !== 'string') return
    const event: DevToolsEvent = {
      method: message.method,
      params: message.params,
      ...(typeof message.sessionId === 'string' ? { sessionId: message.sessionId } : {}),
    }
    for (const listener of this.#listeners) listener(event)
  }

  #fail(error: Error): void {
    if (this.#closed) return
    this.#closed = true
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
    this.#listeners.clear()
  }
}
