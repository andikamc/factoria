/**
 * `@factoria-js/typesense`: a `SearchDriver` that talks to Typesense over HTTP with the
 * global `fetch`. No runtime dependencies.
 *
 * Collection layout: one collection per index. Text fields are stored as `t_<field>`, filters as
 * `f_<filter>`. Document ids and filter values are stored percent-encoded (filters also carry a
 * type prefix), so no stored value can ever contain a backtick, comma or bracket and break out of
 * a `filter_by` expression.
 */
import { FactoriaError } from '@factoria-js/core'
import type { SearchDocument, SearchDriver, SearchHits, SearchIndexDefinition, SearchQuery } from '@factoria-js/search/contracts'

export interface TypesenseOptions {
  /** Base URL, e.g. `http://127.0.0.1:8108`. */
  readonly host: string
  /** API key. Sent as `X-TYPESENSE-API-KEY`; never written into an error message. */
  readonly apiKey: string
  /** Per-request timeout, in ms. Default 30 000. */
  readonly requestTimeoutMs?: number
}

type FilterValue = SearchQuery['filters'][string]

interface TypesenseSearchResponse {
  readonly found: number
  readonly hits: ReadonlyArray<{ readonly document: { readonly id: string } }>
}

interface RequestOptions {
  readonly body?: string
  readonly contentType?: string
  readonly accept404?: boolean
}

const NAME = /^\w+$/

function checkName(kind: string, name: string): string {
  if (!NAME.test(name)) throw new TypeError(`Invalid search ${kind} name "${name}": use letters, digits and underscores`)
  return name
}

/** Stored form of a filter value: `<type>:<percent-encoded text>`. Safe inside backticks. */
function storedFilter(value: FilterValue): string {
  if (value === null || value === undefined) return 'null:'
  if (value instanceof Date) return `date:${encodeURIComponent(value.toISOString())}`
  return `${typeof value}:${encodeURIComponent(String(value))}`
}

/** Typesense reads `"phrase"`, a leading `-word` and `*` as operators; user text must be plain words. */
function plainWords(text: string): string {
  const words = text.replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim()
  return words === '' ? '*' : words
}

function fail(what: string, detail: string, cause?: unknown): FactoriaError {
  return new FactoriaError('FCT_E107', `Typesense ${what} failed: ${detail}`, cause === undefined ? {} : { cause })
}

function collectionPath(index: SearchIndexDefinition): string {
  return `/collections/${encodeURIComponent(index.name)}`
}

export function typesense(options: TypesenseOptions): SearchDriver {
  const host = options.host.replace(/\/+$/, '')
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000

  async function call(method: string, path: string, request: RequestOptions = {}): Promise<{ status: number; text: string }> {
    const what = `${method} ${path.split('?')[0]}`
    let response: Response
    try {
      response = await fetch(`${host}${path}`, {
        method,
        headers: { 'X-TYPESENSE-API-KEY': options.apiKey, 'content-type': request.contentType ?? 'application/json' },
        body: request.body,
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
    } catch (error) {
      throw fail(what, error instanceof Error ? error.message : 'request error', error)
    }
    const text = await response.text()
    if (!response.ok && !(request.accept404 === true && response.status === 404)) {
      let message = ''
      try {
        const parsed = JSON.parse(text) as { message?: unknown }
        if (typeof parsed.message === 'string') message = ` ${parsed.message}`
      } catch {
        // not JSON
      }
      throw fail(what, `HTTP ${response.status}${message}`)
    }
    return { status: response.status, text }
  }

  async function create(index: SearchIndexDefinition): Promise<void> {
    const fields = [
      ...Object.keys(index.fields).map((name) => ({ name: `t_${checkName('field', name)}`, type: 'string', optional: true })),
      ...index.filters.map((name) => ({ name: `f_${checkName('filter', name)}`, type: 'string', optional: true })),
    ]
    const response = await fetch(`${host}/collections`, {
      method: 'POST',
      headers: { 'X-TYPESENSE-API-KEY': options.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ name: index.name, fields }),
      signal: AbortSignal.timeout(requestTimeoutMs),
    }).catch((error: unknown) => {
      throw fail('POST /collections', error instanceof Error ? error.message : 'request error', error)
    })
    await response.text()
    // 409 = it already exists (another worker created it first): that is the goal.
    if (!response.ok && response.status !== 409) throw fail('POST /collections', `HTTP ${response.status}`)
  }

  return {
    name: 'typesense',

    async ensureIndex(index) {
      const existing = await call('GET', collectionPath(index), { accept404: true })
      if (existing.status === 404) await create(index)
    },

    async upsert(index, documents: readonly SearchDocument[]) {
      if (documents.length === 0) return
      const lines = documents.map((document) => {
        const body: Record<string, string> = { id: encodeURIComponent(document.id) }
        for (const [name, text] of Object.entries(document.fields)) body[`t_${checkName('field', name)}`] = text
        for (const [name, value] of Object.entries(document.filters)) body[`f_${checkName('filter', name)}`] = storedFilter(value)
        return JSON.stringify(body)
      })
      const { text } = await call('POST', `${collectionPath(index)}/documents/import?action=upsert`, { body: lines.join('\n'), contentType: 'text/plain' })
      for (const line of text.split('\n')) {
        if (line === '') continue
        const result = JSON.parse(line) as { success?: boolean; error?: string }
        if (result.success !== true) throw fail('document import', result.error ?? 'a document was rejected')
      }
    },

    async remove(index, ids) {
      if (ids.length === 0) return
      const filter = `id:[${ids.map((id) => `\`${encodeURIComponent(id)}\``).join(',')}]`
      await call('DELETE', `${collectionPath(index)}/documents?filter_by=${encodeURIComponent(filter)}&batch_size=1000`)
    },

    async flush(index) {
      // Dropping and recreating is the one call that empties a collection regardless of its size.
      await call('DELETE', collectionPath(index), { accept404: true })
      await create(index)
    },

    async search(index, query): Promise<SearchHits> {
      const names = Object.keys(index.fields)
      const filters = Object.entries(query.filters).map(([name, value]) => `f_${checkName('filter', name)}:=\`${storedFilter(value)}\``)
      const params = new URLSearchParams({
        q: plainWords(query.text),
        query_by: names.map((name) => `t_${name}`).join(','),
        query_by_weights: names.map((name) => String(Math.max(1, Math.round(index.fields[name]!.weight)))).join(','),
        // Every word must match: do not let Typesense drop tokens to find "something".
        drop_tokens_threshold: '0',
        limit: String(query.limit),
        offset: String(query.offset),
        include_fields: 'id',
      })
      if (filters.length > 0) params.set('filter_by', filters.join(' && '))
      const { text } = await call('GET', `${collectionPath(index)}/documents/search?${params.toString()}`)
      const response = JSON.parse(text) as TypesenseSearchResponse
      return { ids: response.hits.map((hit) => decodeURIComponent(hit.document.id)), total: response.found }
    },
  }
}
