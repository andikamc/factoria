/**
 * `@factoria-js/meilisearch`: a `SearchDriver` that talks to Meilisearch over HTTP with
 * the global `fetch`. No runtime dependencies.
 *
 * Document layout: `{ key, id, fields: { <field>: text }, filters: { <filter>: value } }`.
 * `key` is the primary key (the id, base64url-encoded, because Meilisearch only accepts
 * `[A-Za-z0-9_-]` keys); `id` keeps the original. Text fields and filters live in separate
 * objects so a field and a filter with the same name never collide.
 */
import { FactoriaError } from '@factoria-js/core'
import type { SearchDocument, SearchDriver, SearchHits, SearchIndexDefinition, SearchQuery } from '@factoria-js/search/contracts'

export interface MeilisearchOptions {
  /** Base URL, e.g. `http://127.0.0.1:7700`. */
  readonly host: string
  /** Master or admin API key. Sent as a bearer token; never written into an error message. */
  readonly apiKey?: string
  /** How long to wait for an indexing task, in ms. Default 60 000. */
  readonly taskTimeoutMs?: number
  /** Per-request timeout, in ms. Default 30 000. */
  readonly requestTimeoutMs?: number
}

type FilterValue = SearchQuery['filters'][string]

interface MeiliTask {
  readonly uid: number
  readonly status: 'enqueued' | 'processing' | 'succeeded' | 'failed' | 'canceled'
  readonly error?: { readonly code?: string; readonly message?: string }
}

interface MeiliSearchResponse {
  readonly hits: ReadonlyArray<{ readonly id: string }>
  readonly estimatedTotalHits?: number
  readonly totalHits?: number
}

const FILTER_NAME = /^\w+$/

function encodeKey(id: string): string {
  return Buffer.from(id, 'utf8').toString('base64url')
}

/** Meilisearch reads `"phrase"` and a leading `-word` as operators; user text must be plain words. */
function plainWords(text: string): string {
  return text.replaceAll('"', ' ').replace(/(^|\s)-+/g, '$1').trim()
}

function storedValue(value: FilterValue): unknown {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'bigint') return value.toString()
  return value
}

function quote(text: string): string {
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function filterExpression(name: string, value: FilterValue): string {
  if (!FILTER_NAME.test(name)) throw new TypeError(`Invalid search filter name "${name}": use letters, digits and underscores`)
  const attribute = `filters.${name}`
  const stored = storedValue(value)
  if (stored === null || stored === undefined) return `${attribute} IS NULL`
  if (typeof stored === 'number') {
    if (!Number.isFinite(stored)) throw new TypeError(`Invalid search filter value for "${name}"`)
    return `${attribute} = ${stored}`
  }
  if (typeof stored === 'boolean') return `${attribute} = ${stored}`
  return `${attribute} = ${quote(String(stored))}`
}

function fail(what: string, detail: string, cause?: unknown): FactoriaError {
  return new FactoriaError('FCT_E107', `Meilisearch ${what} failed: ${detail}`, cause === undefined ? {} : { cause })
}

function indexPath(index: SearchIndexDefinition): string {
  return `/indexes/${encodeURIComponent(index.name)}`
}

export function meilisearch(options: MeilisearchOptions): SearchDriver {
  const host = options.host.replace(/\/+$/, '')
  const taskTimeoutMs = options.taskTimeoutMs ?? 60_000
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const what = `${method} ${path.split('?')[0]}`
    let response: Response
    try {
      response = await fetch(`${host}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(options.apiKey === undefined ? {} : { authorization: `Bearer ${options.apiKey}` }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
    } catch (error) {
      throw fail(what, error instanceof Error ? error.message : 'request error', error)
    }
    const text = await response.text()
    let parsed: unknown
    try {
      parsed = text === '' ? undefined : JSON.parse(text)
    } catch {
      parsed = undefined
    }
    if (!response.ok) {
      const message = (parsed as { message?: unknown } | undefined)?.message
      throw fail(what, `HTTP ${response.status}${typeof message === 'string' ? ` ${message}` : ''}`)
    }
    return parsed as T
  }

  async function waitFor(enqueued: { readonly taskUid: number }, what: string): Promise<MeiliTask> {
    const deadline = Date.now() + taskTimeoutMs
    let delay = 5
    for (;;) {
      const task = await call<MeiliTask>('GET', `/tasks/${enqueued.taskUid}`)
      if (task.status === 'succeeded') return task
      if (task.status === 'failed' || task.status === 'canceled') return task
      if (Date.now() >= deadline) throw fail(what, `task ${enqueued.taskUid} did not finish within ${taskTimeoutMs} ms`)
      await new Promise((resolve) => setTimeout(resolve, delay))
      delay = Math.min(delay * 2, 100)
    }
  }

  async function run(method: string, path: string, body?: unknown): Promise<void> {
    const task = await waitFor(await call<{ taskUid: number }>(method, path, body), `${method} ${path.split('?')[0]}`)
    if (task.status !== 'succeeded') {
      throw fail(`${method} ${path.split('?')[0]}`, `task ${task.uid} ${task.status}${task.error?.message === undefined ? '' : `: ${task.error.message}`}`)
    }
  }

  return {
    name: 'meilisearch',

    async ensureIndex(index) {
      const created = await waitFor(await call<{ taskUid: number }>('POST', '/indexes', { uid: index.name, primaryKey: 'key' }), 'POST /indexes')
      if (created.status !== 'succeeded' && created.error?.code !== 'index_already_exists') {
        throw fail('POST /indexes', `task ${created.uid} ${created.status}${created.error?.message === undefined ? '' : `: ${created.error.message}`}`)
      }
      // Meilisearch ranks earlier searchable attributes higher, so order by descending weight.
      const searchable = Object.entries(index.fields)
        .toSorted((a, b) => b[1].weight - a[1].weight)
        .map(([name]) => `fields.${name}`)
      await run('PATCH', `${indexPath(index)}/settings`, {
        searchableAttributes: searchable,
        filterableAttributes: index.filters.map((name) => `filters.${name}`),
        displayedAttributes: ['id'],
      })
    },

    async upsert(index, documents: readonly SearchDocument[]) {
      if (documents.length === 0) return
      await run(
        'POST',
        `${indexPath(index)}/documents?primaryKey=key`,
        documents.map((document) => ({
          key: encodeKey(document.id),
          id: document.id,
          fields: document.fields,
          filters: Object.fromEntries(Object.entries(document.filters).map(([name, value]) => [name, storedValue(value)])),
        })),
      )
    },

    async remove(index, ids) {
      if (ids.length === 0) return
      await run('POST', `${indexPath(index)}/documents/delete-batch`, ids.map(encodeKey))
    },

    async flush(index) {
      await run('DELETE', `${indexPath(index)}/documents`)
    },

    async search(index, query): Promise<SearchHits> {
      const filter = Object.entries(query.filters).map(([name, value]) => filterExpression(name, value))
      // Page-aligned requests get an exact total; otherwise Meilisearch only has an estimate.
      const aligned = query.limit > 0 && query.offset % query.limit === 0
      const response = await call<MeiliSearchResponse>('POST', `${indexPath(index)}/search`, {
        q: plainWords(query.text),
        filter: filter.length === 0 ? undefined : filter,
        attributesToRetrieve: ['id'],
        matchingStrategy: 'all',
        ...(aligned ? { hitsPerPage: query.limit, page: query.offset / query.limit + 1 } : { limit: query.limit, offset: query.offset }),
      })
      return { ids: response.hits.map((hit) => hit.id), total: response.totalHits ?? response.estimatedTotalHits ?? response.hits.length }
    },
  }
}
