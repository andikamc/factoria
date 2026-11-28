import { FactoriaError } from '@factoria-js/core'
import type { Database, DbValue, Dialect, Row } from './contracts.ts'
import { sqliteDialect } from './dialects/sqlite.ts'

/**
 * Checks for SQL text a client sends to run against its own database (report tools, query executors).
 *
 * The SQL belongs to the client by design, so this is not an injection filter: it must run with that
 * client's own credentials. It stops the failures that break the COUNT/LIMIT wrappers, several statements
 * hiding behind a comment or string, and an empty query.
 *
 * Comment and string rules follow the engine. MySQL and MariaDB (`mysql` dialect) have backslash escapes,
 * `#` comments and backtick identifiers. Every other dialect uses standard SQL: `#` is never a comment.
 */

const invalid = (message: string) => new FactoriaError('FCT_E141', message, { expose: true })

/** A PostgreSQL dollar-quote opener at the start of the text: `$$` or `$tag$`, tag not starting with a digit. */
const DOLLAR_QUOTE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/

interface SqlSegment {
  readonly kind: 'code' | 'ignored'
  readonly text: string
}

/**
 * Splits `sql` into alternating code segments and ignored segments (comments, string literals, quoted identifiers),
 * using the dialect's comment and quoting rules. Throws FCT_E141 for unterminated literals/comments or dollar quotes.
 */
function scanSql(sql: string, dialect: Dialect): SqlSegment[] {
  const mysql = dialect.name === 'mysql'
  const segments: SqlSegment[] = []
  let codeStart = 0
  let index = 0

  const flushCode = (end: number): void => {
    if (end > codeStart) segments.push({ kind: 'code', text: sql.slice(codeStart, end) })
  }

  while (index < sql.length) {
    const char = sql[index]!
    const next = sql[index + 1]
    if (char === '-' && next === '-' && (!mysql || sql[index + 2] === undefined || /\s/.test(sql[index + 2]!))) {
      flushCode(index)
      const end = sql.indexOf('\n', index)
      const nextIndex = end === -1 ? sql.length : end
      segments.push({ kind: 'ignored', text: sql.slice(index, nextIndex) })
      index = nextIndex
      codeStart = index
      continue
    }
    if (mysql && char === '#') {
      flushCode(index)
      const end = sql.indexOf('\n', index)
      const nextIndex = end === -1 ? sql.length : end
      segments.push({ kind: 'ignored', text: sql.slice(index, nextIndex) })
      index = nextIndex
      codeStart = index
      continue
    }
    if (char === '/' && next === '*') {
      flushCode(index)
      const end = sql.indexOf('*/', index + 2)
      if (end === -1) throw invalid('The query has an unterminated block comment.')
      const nextIndex = end + 2
      segments.push({ kind: 'ignored', text: sql.slice(index, nextIndex) })
      index = nextIndex
      codeStart = index
      continue
    }
    if (char === "'" || char === '"' || (mysql && char === '`')) {
      flushCode(index)
      // PostgreSQL E'…' strings take backslash escapes like MySQL strings; the E must start a token.
      const escapes = mysql ? char !== '`' : char === "'" && dialect.name === 'postgres' && (sql[index - 1] === 'E' || sql[index - 1] === 'e') && !/[A-Za-z0-9_$]/.test(sql[index - 2] ?? '')
      let cursor = index + 1
      for (;;) {
        if (cursor >= sql.length) throw invalid('The query has an unterminated quoted string or identifier.')
        const current = sql[cursor]
        if (current === '\\' && escapes) {
          cursor += 2
          continue
        }
        if (current === char) {
          if (sql[cursor + 1] === char) {
            cursor += 2
            continue
          }
          break
        }
        cursor += 1
      }
      const nextIndex = cursor + 1
      segments.push({ kind: 'ignored', text: sql.slice(index, nextIndex) })
      index = nextIndex
      codeStart = index
      continue
    }
    // A `$` inside a name (`foo$bar`) is part of that name, never a dollar-quote opener.
    if (char === '$' && !mysql && !/[A-Za-z0-9_$]/.test(sql[index - 1] ?? '') && DOLLAR_QUOTE.test(sql.slice(index, index + 80))) {
      throw invalid('Dollar-quoted strings are not supported in client SQL.')
    }
    index += 1
  }
  flushCode(sql.length)
  return segments
}

/**
 * Strips comments and string literals so `;` inside them is not mistaken for a statement end.
 * Throws for an unterminated string, identifier or block comment, and for a dollar-quote opener outside
 * MySQL (where `$1` parameters stay allowed).
 */
function codeOnly(sql: string, dialect: Dialect): string {
  return scanSql(sql, dialect)
    .map((segment) => (segment.kind === 'code' ? segment.text : ' '))
    .join('')
}

const TOKEN_VALUE = /^[A-Za-z0-9_]+$/

/** Options for `substituteSqlTokens`. */
export interface SubstituteSqlTokensOptions {
  /** Dialect whose comment and quoting rules govern which parts of `sql` are skipped (default: standard SQL). */
  readonly dialect?: Dialect
}

/**
 * Replaces declared bracket tokens such as `[CLIENT_ID]` in SQL code outside string literals, quoted identifiers,
 * and comments. Every declared token value must match `/^[A-Za-z0-9_]+$/` (throws `FCT_E141` otherwise). Unknown
 * bracket tokens are left unchanged. Uses `options.dialect` (default: standard SQL) for comment and quoting rules;
 * PostgreSQL dollar-quoted strings are not supported and throw `FCT_E141` when `dialect` is `postgresDialect`.
 */
export function substituteSqlTokens(sql: string, tokens: Readonly<Record<string, string>>, options: SubstituteSqlTokensOptions = {}): string {
  const values = new Map<string, string>()
  for (const [name, value] of Object.entries(tokens)) {
    if (typeof value !== 'string' || !TOKEN_VALUE.test(value)) {
      throw invalid(`Token "${name}" value must match /^[A-Za-z0-9_]+$/.`)
    }
    values.set(name, value)
  }
  const dialect = options.dialect ?? sqliteDialect
  const segments = scanSql(sql, dialect)
  return segments
    .map((segment) =>
      segment.kind === 'ignored'
        ? segment.text
        : segment.text.replace(/\[([^[\]]+)\]/g, (full, name: string) => values.get(name) ?? full),
    )
    .join('')
}

/**
 * One statement, trimmed, without trailing `;`. Throws FCT_E141 for an empty or comment-only query, for
 * more than one statement, and for unterminated strings, identifiers or block comments. The returned text
 * is the original SQL (comments and strings intact).
 */
export function singleStatement(sql: string, dialect: Dialect): string {
  let text = sql.trim()
  if (text === '') throw invalid('The query is empty.')
  // Drop trailing semicolons (and whitespace between them) from the original text.
  while (text.endsWith(';')) text = text.slice(0, -1).trimEnd()
  const code = codeOnly(text, dialect)
  if (code.trim() === '') throw invalid('The query is empty.')
  if (code.includes(';')) throw invalid('Send one SQL statement per request.')
  return text
}

/**
 * `select count(*)` over the statement as a derived table, aliased in the dialect's own syntax. The newline
 * keeps a trailing `-- note` comment from swallowing the closing parenthesis.
 */
export function countSql(statement: string, dialect: Dialect): string {
  const quoted = dialect.quoteIdentifier('factoria_count')
  const alias = dialect.subqueryAlias?.(quoted) ?? `as ${quoted}`
  return `select count(*) as aggregate from (\n${statement}\n) ${alias}`
}

/** True when the statement already ends in its own LIMIT (comments and string literals ignored). */
export function hasTrailingLimit(statement: string, dialect: Dialect): boolean {
  return /\blimit\s+\d+(\s*(,|\boffset\b)\s*\d+)?\s*$/i.test(codeOnly(statement, dialect).trimEnd())
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

/** A plain table, column or key name (`/^[A-Za-z_][A-Za-z0-9_]{0,63}$/`), quoted for the dialect. Throws FCT_E141 otherwise. */
export function identifier(name: string, dialect: Dialect): string {
  if (!IDENTIFIER.test(name)) throw invalid(`"${name}" is not a plain column name.`)
  return dialect.quoteIdentifier(name)
}

/** Accepts `column` or `table.column` (stripping `table.` when both parts are plain identifiers) and quotes the column. */
function pageColumn(name: string, dialect: Dialect): string {
  const dot = name.indexOf('.')
  if (dot !== -1) {
    const table = name.slice(0, dot)
    const column = name.slice(dot + 1)
    if (IDENTIFIER.test(table) && IDENTIFIER.test(column)) return identifier(column, dialect)
  }
  return identifier(name, dialect)
}

/** Casts a column expression to text in the dialect's syntax for case-insensitive `like` filtering. */
function textExpr(quotedColumn: string, dialect: Dialect): string {
  switch (dialect.name) {
    case 'mysql':
      return `cast(${quotedColumn} as char)`
    case 'mssql':
    case 'sqlserver':
      return `cast(${quotedColumn} as nvarchar(max))`
    case 'oracle':
      return `to_char(${quotedColumn})`
    default:
      return `cast(${quotedColumn} as text)`
  }
}

/** True when the top-level statement has an `ORDER BY` outside parenthesized subqueries. */
function hasTopLevelOrderBy(statement: string, dialect: Dialect): boolean {
  const code = codeOnly(statement, dialect)
  let depth = 0
  let topLevel = ''
  for (const char of code) {
    if (char === '(') depth++
    else if (char === ')' && depth > 0) depth--
    else if (depth === 0) topLevel += char
  }
  return /\border\s+by\b/i.test(topLevel)
}

/** Escapes `!`, `%` and `_` for a LIKE pattern that uses `!` as its escape character. */
function escapeLike(value: string): string {
  return value.replace(/[!%_]/g, (char) => `!${char}`)
}

/** Options of `pageClientSql`: optional search and filters, the ordering, and the page window. */
export interface PageClientSqlOptions {
  /** Global `like` search OR'ed across `columns`. */
  readonly search?: { readonly value: string; readonly columns: readonly string[] }
  /** Per-column case-insensitive contains search (`lower(cast(col as …)) like lower(?)`); empty values are ignored. */
  readonly columnSearch?: Readonly<Record<string, string>>
  /** Exact-match filters AND'ed together; `null` compiles to `is null`. */
  readonly filters?: Readonly<Record<string, string | number | boolean | null>>
  /** Outer result ordering. */
  readonly order?: readonly { readonly column: string; readonly dir: 'asc' | 'desc' }[]
  /** Zero-based row offset (integer ≥ 0). */
  readonly offset: number
  /** Maximum rows per page (integer from 1 to 10 000). */
  readonly limit: number
  /** Optional cancellation signal. */
  readonly signal?: AbortSignal
}

/** Result of `pageClientSql`: the bare and filtered counts, and the requested page. */
export interface PagedClientSql {
  /** Total rows matching the bare statement before search and filters. */
  readonly total: number
  /** Rows matching the statement after search and filters. */
  readonly filtered: number
  /** The requested page of rows. */
  readonly rows: readonly Row[]
}

/**
 * Pages, searches and filters a client's own SQL without string-building its values: names are validated and quoted,
 * and every value is a bound parameter. `total` counts the bare statement, `filtered` counts it with the search and
 * filters (reusing `total` when there are no conditions), and `rows` is the requested page. When there are no
 * conditions and no outer `order`, the client statement is paged directly so its own `ORDER BY` is preserved.
 */
export async function pageClientSql(db: Database, sql: string, options: PageClientSqlOptions): Promise<PagedClientSql> {
  const dialect = db.dialect
  const statement = singleStatement(sql, dialect)
  if (hasTrailingLimit(statement, dialect)) throw invalid('remove LIMIT; paging adds its own')
  if (!Number.isSafeInteger(options.offset) || options.offset < 0) throw invalid('offset must be an integer ≥ 0.')
  if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 10_000) throw invalid('limit must be an integer from 1 to 10000.')

  const alias = dialect.subqueryAlias?.(dialect.quoteIdentifier('factoria_page')) ?? `as ${dialect.quoteIdentifier('factoria_page')}`
  const bindings: DbValue[] = []
  const bind = (value: DbValue): string => {
    bindings.push(value)
    return dialect.placeholder(bindings.length - 1)
  }

  const conditions: string[] = []
  if (options.search !== undefined && options.search.columns.length > 0 && options.search.value !== '') {
    const pattern = `%${escapeLike(options.search.value)}%`
    const ors = options.search.columns.map((column) => `${pageColumn(column, dialect)} like ${bind(pattern)} escape '!'`)
    conditions.push(`(${ors.join(' or ')})`)
  }
  for (const [column, value] of Object.entries(options.columnSearch ?? {})) {
    const quoted = pageColumn(column, dialect)
    if (value === '') continue
    const pattern = `%${escapeLike(value)}%`
    conditions.push(`lower(${textExpr(quoted, dialect)}) like lower(${bind(pattern)}) escape '!'`)
  }
  for (const [column, value] of Object.entries(options.filters ?? {})) {
    const quoted = pageColumn(column, dialect)
    conditions.push(value === null ? `${quoted} is null` : `${quoted} = ${bind(value)}`)
  }
  const where = conditions.length > 0 ? ` where ${conditions.join(' and ')}` : ''

  const countOne = async (sqlText: string, params: readonly DbValue[]): Promise<number> => {
    const result = await db.query<{ aggregate: DbValue }>(sqlText, params, { signal: options.signal })
    return Number(result.rows[0]?.aggregate ?? 0)
  }
  const total = await countOne(countSql(statement, dialect), [])
  const filtered = conditions.length === 0 ? total : await countOne(`select count(*) as aggregate from (\n${statement}\n) ${alias}${where}`, bindings)

  const orderBy = (options.order ?? []).map((entry) => `${pageColumn(entry.column, dialect)} ${entry.dir === 'desc' ? 'desc' : 'asc'}`)
  let paged: string
  if (conditions.length === 0 && orderBy.length === 0) {
    const hasOrder = hasTopLevelOrderBy(statement, dialect)
    paged = dialect.paginate !== undefined
      ? dialect.paginate(`${statement}\n`, options.limit, options.offset, bind, hasOrder)
      : `${statement}\nlimit ${bind(options.limit)} offset ${bind(options.offset)}`
  } else {
    const base = `select * from (\n${statement}\n) ${alias}${where}`
    const sorted = orderBy.length > 0 ? `${base} order by ${orderBy.join(', ')}` : base
    paged = dialect.paginate !== undefined
      ? dialect.paginate(sorted, options.limit, options.offset, bind, orderBy.length > 0)
      : `${sorted} limit ${bind(options.limit)} offset ${bind(options.offset)}`
  }
  const rows = (await db.query<Row>(paged, bindings, { signal: options.signal })).rows
  return { total, filtered, rows }
}
