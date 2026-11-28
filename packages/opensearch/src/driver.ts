/**
 * `@factoria-js/opensearch`: a `SearchDriver` that talks to OpenSearch over HTTP with the
 * global `fetch`. No runtime dependencies.
 *
 * Document layout: `{ fields: { <field>: text }, filters: { <filter>: value } }` with the record
 * id as the document `_id`. Text fields are analysed `text`; filters are exact-match `keyword`.
 * Every write uses `refresh=wait_for`, so a document is searchable as soon as the call returns.
 * One primary shard keeps relevance scores comparable (no per-shard IDF skew).
 */
import { FactoriaError } from '@factoria-js/core'
import type { SearchDocument, SearchDriver, SearchHits, SearchIndexDefinition, SearchQuery } from '@factoria-js/search/contracts'

export interface OpenSearchOptions {
  /** Node URL, e.g. `http://127.0.0.1:9200`. */
  readonly node: string
  /** HTTP basic credentials. Never written into an error message. */
  readonly auth?: { readonly username: string; readonly password: string }
  /** Per-request timeout, in ms. Default 30 000. */
  readonly requestTimeoutMs?: number
}

type FilterValue = SearchQuery['filters'][string]

interface BulkResponse {
  readonly errors: boolean
  readonly items: ReadonlyArray<Record<string, { readonly status: number; readonly error?: { readonly type?: string; readonly reason?: string } }>>
}

interface SearchResponse {
  readonly hits: { readonly total: { readonly value: number } | number; readonly hits: ReadonlyArray<{ readonly _id: string }> }
}

const NAME = /^\w+$/

function checkName(kind: string, name: string): string {
  if (!NAME.test(name)) throw new TypeError(`Invalid search ${kind} name "${name}": use letters, digits and underscores`)
  return name
}

function storedValue(value: FilterValue): string | number | boolean | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Invalid search filter value')
  return value as string | number | boolean
}

function fail(what: string, detail: string, cause?: unknown): FactoriaError {
  return new FactoriaError('FCT_E107', `OpenSearch ${what} failed: ${detail}`, cause === undefined ? {} : { cause })
}

function errorDetail(status: number, text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { type?: string; reason?: string } }
    if (parsed.error?.type !== undefined) return `HTTP ${status} ${parsed.error.type}${parsed.error.reason === undefined ? '' : `: ${parsed.error.reason}`}`
  } catch {
    // not JSON
  }
  return `HTTP ${status}`
}

function indexPath(index: SearchIndexDefinition): string {
  return `/${encodeURIComponent(index.name)}`
}

export function opensearch(options: OpenSearchOptions): SearchDriver {
  const node = options.node.replace(/\/+$/, '')
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000
  const authorization = options.auth === undefined ? undefined : `Basic ${Buffer.from(`${options.auth.username}:${options.auth.password}`).toString('base64')}`

  async function call(method: string, path: string, body?: string, contentType = 'application/json'): Promise<{ status: number; text: string }> {
    const what = `${method} ${path.split('?')[0]}`
    let response: Response
    try {
      response = await fetch(`${node}${path}`, {
        method,
        headers: { 'content-type': contentType, ...(authorization === undefined ? {} : { authorization }) },
        body,
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
    } catch (error) {
      throw fail(what, error instanceof Error ? error.message : 'request error', error)
    }
    return { status: response.status, text: await response.text() }
  }

  async function json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const { status, text } = await call(method, path, body === undefined ? undefined : JSON.stringify(body))
    if (status < 200 || status >= 300) throw fail(`${method} ${path.split('?')[0]}`, errorDetail(status, text))
    return JSON.parse(text) as T
  }

  async function bulk(index: SearchIndexDefinition, lines: readonly unknown[]): Promise<void> {
    const payload = `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`
    const path = `/${encodeURIComponent(index.name)}/_bulk?refresh=wait_for`
    const { status, text } = await call('POST', path, payload, 'application/x-ndjson')
    if (status < 200 || status >= 300) throw fail('POST _bulk', errorDetail(status, text))
    const result = JSON.parse(text) as BulkResponse
    if (!result.errors) return
    for (const item of result.items) {
      for (const outcome of Object.values(item)) {
        // Deleting an id that is not there is not a failure.
        if (outcome.status >= 400 && outcome.status !== 404) throw fail('POST _bulk', `${outcome.error?.type ?? 'HTTP ' + outcome.status}${outcome.error?.reason === undefined ? '' : `: ${outcome.error.reason}`}`)
      }
    }
  }

  return {
    name: 'opensearch',

    async ensureIndex(index) {
      const fields = Object.fromEntries(Object.keys(index.fields).map((name) => [checkName('field', name), { type: 'text' }]))
      const filters = Object.fromEntries(index.filters.map((name) => [checkName('filter', name), { type: 'keyword' }]))
      const { status, text } = await call(
        'PUT',
        indexPath(index),
        JSON.stringify({
          settings: { index: { number_of_shards: 1, number_of_replicas: 0 } },
          mappings: { dynamic: 'strict', properties: { fields: { properties: fields }, filters: { properties: filters } } },
        }),
      )
      if (status >= 200 && status < 300) return
      let type: string | undefined
      try {
        type = (JSON.parse(text) as { error?: { type?: string } }).error?.type
      } catch {
        // not JSON
      }
      // Idempotent: another call (or worker) created it first.
      if (type === 'resource_already_exists_exception') return
      throw fail(`PUT ${indexPath(index)}`, errorDetail(status, text))
    },

    async upsert(index, documents: readonly SearchDocument[]) {
      if (documents.length === 0) return
      const lines: unknown[] = []
      for (const document of documents) {
        for (const name of Object.keys(document.fields)) checkName('field', name)
        lines.push(
          { index: { _id: document.id } },
          { fields: document.fields, filters: Object.fromEntries(Object.entries(document.filters).map(([name, value]) => [checkName('filter', name), storedValue(value)])) },
        )
      }
      await bulk(index, lines)
    },

    async remove(index, ids) {
      if (ids.length === 0) return
      await bulk(index, ids.map((id) => ({ delete: { _id: id } })))
    },

    async flush(index) {
      await json('POST', `${indexPath(index)}/_delete_by_query?refresh=true&conflicts=proceed&wait_for_completion=true`, { query: { match_all: {} } })
    },

    async search(index, query): Promise<SearchHits> {
      const must: unknown[] =
        query.text.trim() === ''
          ? [{ match_all: {} }]
          : [
              {
                multi_match: {
                  query: query.text,
                  fields: Object.entries(index.fields).map(([name, { weight }]) => `fields.${checkName('field', name)}^${weight}`),
                  operator: 'and',
                  type: 'best_fields',
                },
              },
            ]
      const filter: unknown[] = []
      const missing: unknown[] = []
      for (const [name, value] of Object.entries(query.filters)) {
        const stored = storedValue(value)
        const path = `filters.${checkName('filter', name)}`
        if (stored === null) missing.push({ exists: { field: path } })
        else filter.push({ term: { [path]: stored } })
      }
      const response = await json<SearchResponse>('POST', `${indexPath(index)}/_search`, {
        query: { bool: { must, filter, must_not: missing } },
        from: query.offset,
        size: query.limit,
        _source: false,
        track_total_hits: true,
      })
      const total = typeof response.hits.total === 'number' ? response.hits.total : response.hits.total.value
      // oxlint-disable-next-line eslint/no-underscore-dangle -- `_id` is the OpenSearch field name
      return { ids: response.hits.hits.map((hit) => hit._id), total }
    },
  }
}
