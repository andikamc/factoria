# @factoria-js/opensearch

- **Version**: `1.2.0`
- **Directory**: `packages/opensearch`
- **Description**: Factoria OpenSearch search driver (REST over fetch, no runtime dependencies)

## README

# @factoria-js/opensearch

An [OpenSearch](https://opensearch.org) driver for `@factoria-js/search`. It talks to OpenSearch over its REST API with the global `fetch`, so it has no runtime dependencies. It passes the `@factoria-js/search` conformance suite against a real OpenSearch container.

## Use it

```ts
import { opensearch } from '@factoria-js/opensearch'
import type { SearchIndexDefinition } from '@factoria-js/search/contracts'

const driver = opensearch({ node: 'http://127.0.0.1:9200' })

const reports: SearchIndexDefinition = {
  name: 'reports',
  fields: { title: { weight: 3 }, body: { weight: 1 } },
  filters: ['region'],
}

export async function demo(): Promise<readonly string[]> {
  await driver.ensureIndex(reports)
  await driver.upsert(reports, [{ id: '1', fields: { title: 'October revenue report', body: 'numbers' }, filters: { region: 'bali' } }])
  const { ids } = await driver.search(reports, { text: 'october revenue', filters: { region: 'bali' }, limit: 10, offset: 0 })
  return ids
}
```

With basic auth:

<!-- no-test -->
```ts
opensearch({ node: 'https://search.internal:9200', auth: { username: 'svc', password: process.env['OPENSEARCH_PASSWORD'] ?? '' } })
```

| Option | Meaning |
|---|---|
| `node` | URL of an OpenSearch node |
| `auth` | HTTP basic credentials. Never put in an error message |
| `requestTimeoutMs` | Per-request timeout. Default 30 000 |

Engine failures throw `FactoriaError` `FCT_E107`.

## How it behaves

- **Ranking.** `multi_match` over `fields.<name>^<weight>` with `operator: and`, so every word must match and the title outranks the body. Scores are BM25. The index has one primary shard so scores are not skewed by per-shard term statistics; with several shards, ranking of near-equal documents can vary.
- **Plain words.** User text goes in the `query` of a `multi_match`, which does not parse operators, so quotes, `-`, `*` and `:` are plain text.
- **Consistency.** OpenSearch is near-real-time. Writes use `refresh=wait_for` and `flush` refreshes, so a document is searchable as soon as the call returns. This makes writes slower than with a background refresh.
- **Totals.** `track_total_hits` is on, so the total is exact.
- **Filters.** Exact `term` matches on `keyword` fields. The mapping is `strict`, so only declared fields and filters can be indexed.
- **Index settings.** Created with `number_of_shards: 1` and `number_of_replicas: 0`. Change replicas on the cluster if you need them.
- **`flush`.** Runs `_delete_by_query` on every document and keeps the index and its mapping.

## Run the conformance test

```sh
FCT_REQUIRE_DOCKER=1 node --no-warnings --test packages/opensearch/test/conformance.test.ts
```

The test starts `opensearchproject/opensearch:2.17.1` (security plugin off, 512 MB heap) as `factoria-conformance-opensearch-<pid>` and removes it afterwards. Allow a few minutes for the first run. Without Docker it skips; `FCT_DOCKER=0` forces a skip, and `FCT_REQUIRE_DOCKER=1` makes a missing Docker a failure.

## Public entry point

`packages/opensearch/src/index.ts`

```ts
/** Public API of `@factoria-js/opensearch`. */
export { opensearch } from './driver.ts'
export type { OpenSearchOptions } from './driver.ts'
```
