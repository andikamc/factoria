import type { Database, DbValue } from '@factoria-js/database'
import type { SearchDocument, SearchDriver, SearchHits, SearchIndexDefinition, SearchQuery } from './contracts.ts'

/** Words of the query: letters and digits only, so no engine sees query syntax from users. */
export function terms(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKC')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((term) => term.length > 0)
    .slice(0, 32)
}

function tableOf(index: SearchIndexDefinition): string {
  return `factoria_search_${index.name}`
}

/**
 * The built-in `database` driver, one shadow table per index:
 * - SQLite: an FTS5 virtual table ranked with `bm25()` and field weights (built into `node:sqlite`);
 * - PostgreSQL: a `tsvector` column with `setweight()` per field, a GIN index, `ts_rank`;
 * - MySQL / MariaDB: a `FULLTEXT` index per field, scores combined with the field weights.
 * Filters are plain columns. Every query uses bindings; the text is reduced to words first.
 */
export function databaseSearchDriver(database: () => Database): SearchDriver {
  const ensured = new Set<string>()

  const columnsOf = (index: SearchIndexDefinition): string[] => Object.keys(index.fields)

  return {
    name: 'database',

    async ensureIndex(index) {
      if (ensured.has(index.name)) return
      const db = database()
      const q = (name: string): string => db.dialect.quoteIdentifier(name)
      const table = tableOf(index)
      const fields = columnsOf(index)
      const filters = index.filters
      if (!(await db.schema.hasTable(table))) {
        if (db.dialect.name === 'sqlite') {
          await db.rawQuery(`create virtual table ${q(table)} using fts5(${[...fields.map(q), ...['record_id', ...filters].map((name) => `${q(name)} unindexed`)].join(', ')}, tokenize = 'unicode61 remove_diacritics 2')`)
        } else if (db.dialect.name === 'postgres') {
          await db.rawQuery(`create table ${q(table)} (${q('record_id')} varchar(64) primary key, ${[...fields, ...filters].map((name) => `${q(name)} text`).join(', ')}, ${q('document')} tsvector not null)`)
          await db.rawQuery(`create index ${q(`${table}_document_idx`)} on ${q(table)} using gin (${q('document')})`)
        } else {
          await db.rawQuery(`create table ${q(table)} (${q('record_id')} varchar(64) primary key, ${[...fields.map((name) => `${q(name)} text`), ...filters.map((name) => `${q(name)} varchar(255)`)].join(', ')}, ${fields.map((name) => `fulltext ${q(`${name}_ft`)} (${q(name)})`).join(', ')}) engine=InnoDB default charset=utf8mb4`)
        }
      }
      ensured.add(index.name)
    },

    async upsert(index, documents) {
      if (documents.length === 0) return
      const db = database()
      const q = (name: string): string => db.dialect.quoteIdentifier(name)
      const p = (i: number): string => db.dialect.placeholder(i)
      const table = tableOf(index)
      const fields = columnsOf(index)
      await db.transaction(async (trx) => {
        for (const document of documents) {
          await trx.rawQuery(`delete from ${q(table)} where ${q('record_id')} = ${p(0)}`, [document.id])
          const values: DbValue[] = [document.id, ...fields.map((name) => document.fields[name] ?? ''), ...index.filters.map((name) => stringify(document.filters[name]))]
          const names = ['record_id', ...fields, ...index.filters]
          if (db.dialect.name === 'postgres') {
            // A-D weights by rank of the field weight: the heaviest field gets A.
            const ranked = fields.toSorted((a, b) => index.fields[b]!.weight - index.fields[a]!.weight)
            const label = (name: string): string => 'ABCD'[Math.min(3, ranked.indexOf(name))]!
            const vector = fields.map((name, position) => `setweight(to_tsvector('simple', coalesce(${p(position + 1)}::text, '')), '${label(name)}')`).join(' || ')
            await trx.rawQuery(`insert into ${q(table)} (${[...names, 'document'].map(q).join(', ')}) values (${names.map((_, position) => p(position)).join(', ')}, ${vector})`, values)
          } else {
            await trx.rawQuery(`insert into ${q(table)} (${names.map(q).join(', ')}) values (${names.map((_, position) => p(position)).join(', ')})`, values)
          }
        }
      })
    },

    async remove(index, ids) {
      if (ids.length === 0) return
      const db = database()
      await db.from(tableOf(index)).whereIn('record_id', [...ids]).delete()
    },

    async flush(index) {
      const db = database()
      await db.rawQuery(`delete from ${db.dialect.quoteIdentifier(tableOf(index))}`)
    },

    async search(index, query): Promise<SearchHits> {
      const db = database()
      const q = (name: string): string => db.dialect.quoteIdentifier(name)
      const table = tableOf(index)
      const fields = columnsOf(index)
      const words = terms(query.text)
      if (words.length === 0) return { ids: [], total: 0 }

      // Placeholders are numbered per statement ($1… on PostgreSQL), so each part builds its own list.
      const statement = () => {
        const bindings: DbValue[] = []
        const bind = (value: DbValue): string => {
          bindings.push(value)
          return db.dialect.placeholder(bindings.length - 1)
        }
        return { bindings, bind }
      }
      const matchSql = (bind: (value: DbValue) => string): string => {
        if (db.dialect.name === 'sqlite') return `${q(table)} match ${bind(words.map((word) => `"${word}"`).join(' '))}`
        if (db.dialect.name === 'postgres') return `${q('document')} @@ to_tsquery('simple', ${bind(words.join(' & '))})`
        // Boolean mode with a prefix per word: every word must appear (MySQL / MariaDB).
        return `(${fields.map((name) => `match(${q(name)}) against (${bind(words.map((word) => `+${word}*`).join(' '))} in boolean mode)`).join(' or ')})`
      }
      const scoreSql = (bind: (value: DbValue) => string): string => {
        if (db.dialect.name === 'sqlite') return `bm25(${q(table)}, ${fields.map((name) => index.fields[name]!.weight).join(', ')})`
        if (db.dialect.name === 'postgres') return `-ts_rank(${q('document')}, to_tsquery('simple', ${bind(words.join(' & '))}))`
        // MySQL relevance (TF-IDF) is not comparable across separate FULLTEXT indexes: one rare body
        // match can outscore a title match (tested). The weight therefore applies per field that
        // matches at all, and relevance only breaks ties within the same weighted set of fields.
        return `-(${fields
          .map((name) => {
            // Each placeholder is bound once, so the relevance expression is built twice.
            const relevance = (): string => `match(${q(name)}) against (${bind(words.join(' '))} in natural language mode)`
            return `(case when ${relevance()} > 0 then ${index.fields[name]!.weight} else 0 end) + least(${relevance()}, 0.999) / 1000`
          })
          .join(' + ')})`
      }
      const whereSql = (bind: (value: DbValue) => string): string =>
        [matchSql(bind), ...Object.entries(query.filters).map(([name, value]) => `${q(name)} = ${bind(stringify(value))}`)].join(' and ')

      const select = statement()
      const score = scoreSql(select.bind)
      const where = whereSql(select.bind)
      const rows = await db.rawQuery(
        `select ${q('record_id')}, ${score} as ${q('score')} from ${q(table)} where ${where} order by ${q('score')} asc, ${q('record_id')} asc limit ${select.bind(query.limit)} offset ${select.bind(query.offset)}`,
        select.bindings,
      )
      const count = statement()
      const counted = await db.rawQuery(`select count(*) as ${q('total')} from ${q(table)} where ${whereSql(count.bind)}`, count.bindings)
      return { ids: rows.rows.map((row) => String(row.record_id)), total: Number(counted.rows[0]?.total ?? 0) }
    },
  }
}

function stringify(value: DbValue | undefined): DbValue {
  if (value === undefined || value === null) return null
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? '1' : '0'
  return String(value)
}

export type { SearchDocument, SearchQuery }
