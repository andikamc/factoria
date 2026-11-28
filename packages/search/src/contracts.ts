/** Public types of `@factoria-js/search`. Locked once written: change with an ADR. */
import type { Database, DbValue } from '@factoria-js/database'
import type { ModelCtor } from '@factoria-js/orm'

export interface SearchField {
  /** Relative importance; default 1. */
  readonly weight?: number
}

export interface SearchableOptions<A extends string = string> {
  /** Text attributes to index, with weights. */
  readonly fields: Readonly<Partial<Record<A, SearchField>>>
  /** Attributes that `where()` can filter on (stored in the index, exact match). */
  readonly filters?: readonly A[]
}

/** One indexed record, as handed to a driver. */
export interface SearchDocument {
  readonly id: string
  /** Field name → text. */
  readonly fields: Readonly<Record<string, string>>
  /** Filter name → value. */
  readonly filters: Readonly<Record<string, DbValue>>
}

export interface SearchIndexDefinition {
  /** Index name, e.g. `reports`. */
  readonly name: string
  readonly fields: Readonly<Record<string, { readonly weight: number }>>
  readonly filters: readonly string[]
}

export interface SearchQuery {
  readonly text: string
  readonly filters: Readonly<Record<string, DbValue>>
  readonly limit: number
  readonly offset: number
}

export interface SearchHits {
  /** Record ids, best match first. */
  readonly ids: readonly string[]
  readonly total: number
}

/** A search backend. Third-party drivers implement this and pass `@factoria-js/search/conformance`. */
export interface SearchDriver {
  readonly name: string
  /** Creates the index if it does not exist. Idempotent. */
  ensureIndex(index: SearchIndexDefinition): Promise<void>
  /** Inserts or replaces documents. */
  upsert(index: SearchIndexDefinition, documents: readonly SearchDocument[]): Promise<void>
  remove(index: SearchIndexDefinition, ids: readonly string[]): Promise<void>
  /** Removes every document of the index. */
  flush(index: SearchIndexDefinition): Promise<void>
  search(index: SearchIndexDefinition, query: SearchQuery): Promise<SearchHits>
}

/** Result page of `Model.search(...).paginate()`. */
export interface SearchPage<I> {
  readonly data: readonly I[]
  readonly page: number
  readonly perPage: number
  readonly total: number
}

export interface SearchBuilder<I> {
  where(filter: string, value: DbValue): SearchBuilder<I>
  paginate(page: number, perPage: number): Promise<SearchPage<I>>
  get(limit?: number): Promise<readonly I[]>
}

/** What `searchable(Model, options)` returns. */
export interface Searchable<M extends ModelCtor> {
  readonly model: M
  readonly index: SearchIndexDefinition
  search(text: string): SearchBuilder<InstanceType<M>>
  /**
   * Records an index update in the outbox (`factoria_search_outbox`). Pass the transaction that
   * saved the model, so the update commits with the data and is never lost (#3).
   */
  queue(record: InstanceType<M>, operation: 'upsert' | 'remove', client?: Pick<Database, 'from' | 'rawQuery' | 'dialect'>): Promise<void>
  /** Applies pending outbox rows for this model. Idempotent; safe to run from several workers. */
  flushOutbox(): Promise<number>
  /** Rebuilds the whole index from the table (`fct search:import`). */
  importAll(chunkSize?: number): Promise<number>
  /** Clears the index (`fct search:flush`). */
  clear(): Promise<void>
}
