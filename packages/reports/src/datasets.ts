/**
 * Datasets and widget queries. Every dimension, grain, measure and aggregate a widget names is checked
 * against the declaration (FCT_E128). The SELECT list is built only from declared, dialect-quoted
 * identifiers and fixed grain/aggregate templates; filter values and the scope are bound by the query
 * builder. No request text ever reaches SQL. Ratios are computed in JavaScript after aggregation.
 */
import { FactoriaError } from '@factoria-js/core'
import type { DbValue, Dialect, QueryBuilder, Row } from '@factoria-js/database'
import type { Aggregate, ChartSeries, Dataset, DatasetInput, Grain, MeasureRef, WidgetColumn, WidgetRequest, WidgetResult } from './contracts.ts'
import type { ReportClient } from './contracts.ts'
import { applyParsed, defineFilters, parseFilters } from './filters.ts'
import { assertKey, baseOf, own, unknownField } from './util.ts'

const AGGREGATES: ReadonlySet<Aggregate> = new Set(['sum', 'count', 'avg', 'min', 'max', 'countDistinct'])
const GRAINS: ReadonlySet<Grain> = new Set(['day', 'week', 'month', 'year'])
const DEFAULT_LIMIT = 1000
/** Alias of the scoped, filtered rows the widget aggregates. */
const DERIVED = 'fct_rows'

export function defineDataset<Ctx = unknown>(input: DatasetInput<Ctx>): Dataset<Ctx> {
  if (input.model === undefined && input.table === undefined) throw new FactoriaError('FCT_E082', `Dataset "${input.name}" needs a model or a table.`)
  const base = baseOf(input.model ?? { table: input.table! })
  for (const [key, dimension] of Object.entries(input.dimensions)) {
    assertKey('Dimension', key)
    for (const grain of dimension.grains ?? []) if (!GRAINS.has(grain)) throw new FactoriaError('FCT_E082', `Dataset "${input.name}" dimension "${key}": unknown grain "${grain}".`)
  }
  for (const [key, measure] of Object.entries(input.measures)) {
    assertKey('Measure', key)
    if ('ratio' in measure) {
      for (const ref of measure.ratio) {
        const target = input.measures[ref.key]
        if (target === undefined || 'ratio' in target || !target.aggregates.includes(ref.aggregate)) throw new FactoriaError('FCT_E082', `Dataset "${input.name}" ratio "${key}" refers to ${ref.key}/${ref.aggregate}, which is not a declared column measure and aggregate.`)
      }
    } else {
      for (const aggregate of measure.aggregates) if (!AGGREGATES.has(aggregate)) throw new FactoriaError('FCT_E082', `Dataset "${input.name}" measure "${key}": unknown aggregate "${aggregate}".`)
    }
  }
  // Every output column name must be unique: a dimension named like `<measure>_<aggregate>` (or a ratio key)
  // would be overwritten by the measure in each row. `fct_rows` is the derived table's alias.
  const outputs = new Map<string, string>([[DERIVED, 'the internal row alias']])
  const claim = (name: string, what: string): void => {
    const taken = outputs.get(name)
    if (taken !== undefined) throw new FactoriaError('FCT_E082', `Dataset "${input.name}": ${what} and ${taken} both produce the output column "${name}"; rename one.`)
    outputs.set(name, what)
  }
  for (const [key, measure] of Object.entries(input.measures)) {
    if ('ratio' in measure) claim(key, `ratio measure "${key}"`)
    else for (const aggregate of measure.aggregates) claim(measureKey({ key, aggregate }), `measure "${key}" (${aggregate})`)
  }
  for (const key of Object.keys(input.dimensions)) claim(key, `dimension "${key}"`)
  const maxLimit = input.maxLimit ?? DEFAULT_LIMIT
  if (!Number.isInteger(maxLimit) || maxLimit < 1) throw new FactoriaError('FCT_E082', `Dataset "${input.name}": maxLimit must be a positive integer.`)
  return Object.freeze({
    kind: 'dataset' as const,
    name: input.name,
    table: base.table,
    primaryKey: base.primaryKey,
    softDeletes: base.softDeletes,
    dimensions: input.dimensions,
    measures: input.measures,
    filters: input.filters === undefined ? undefined : defineFilters(input.model ?? { table: base.table, primaryKey: base.primaryKey }, input.filters),
    scope: input.scope,
    maxLimit,
  })
}

const registry = new Map<string, Dataset<never>>()

/** Registers a dataset by name (an explicit registry: nothing is discovered from the file system). */
export function registerDataset(dataset: Dataset<never> | Dataset<unknown>): void {
  if (registry.has(dataset.name) && registry.get(dataset.name) !== dataset) throw new FactoriaError('FCT_E082', `A dataset named "${dataset.name}" is already registered.`)
  registry.set(dataset.name, dataset as Dataset<never>)
}

/** A registered dataset; an unknown name is FCT_E128 (it usually comes from a request). */
export function getDataset<Ctx = unknown>(name: string): Dataset<Ctx> {
  const dataset = registry.get(name)
  if (dataset === undefined) throw unknownField(`Unknown dataset "${name}".`, name, [...registry.keys()])
  return dataset as unknown as Dataset<Ctx>
}

/** Removes every registration (tests). */
export function clearDatasets(): void {
  registry.clear()
}

/**
 * A date grain as SQL over an already quoted column. Fixed templates per dialect; `grain` is checked against the
 * four grains first (FCT_E082 otherwise), so even a caller passing request text cannot reach the SQL.
 */
export function grainSql(dialect: Dialect, column: string, grain: Grain): string {
  if (typeof grain !== 'string' || !GRAINS.has(grain)) throw new FactoriaError('FCT_E082', `Unknown date grain ${JSON.stringify(grain)}: use day, week, month or year.`)
  switch (dialect.name) {
    case 'postgres':
      // The session time zone is UTC (the driver sets it), so the bucket is a UTC calendar day/week/month/year.
      return `to_char(date_trunc('${grain}', ${column}), 'YYYY-MM-DD')`
    case 'mysql':
      switch (grain) {
        case 'day':
          return `date_format(${column}, '%Y-%m-%d')`
        case 'week':
          // ISO week starting Monday, as PostgreSQL date_trunc('week') and the SQLite template.
          return `date_format(date_sub(${column}, interval weekday(${column}) day), '%Y-%m-%d')`
        case 'month':
          return `date_format(${column}, '%Y-%m-01')`
        case 'year':
          return `date_format(${column}, '%Y-01-01')`
      }
      break
    case 'sqlite':
    case 'libsql':
      switch (grain) {
        case 'day':
          return `strftime('%Y-%m-%d', ${column})`
        case 'week':
          // Monday of the week: weekday 0 = Sunday, so step back (w + 6) % 7 days.
          return `date(${column}, '-' || ((cast(strftime('%w', ${column}) as integer) + 6) % 7) || ' days')`
        case 'month':
          return `strftime('%Y-%m-01', ${column})`
        case 'year':
          return `strftime('%Y-01-01', ${column})`
      }
      break
  }
  throw new FactoriaError('FCT_E075', `Date grains have no SQL for the "${dialect.name}" dialect; they support postgres, mysql (MySQL and MariaDB), sqlite and libsql.`, { meta: { dialect: dialect.name } })
}

function aggregateSql(column: string, aggregate: Aggregate): string {
  switch (aggregate) {
    case 'countDistinct':
      return `count(distinct ${column})`
    case 'count':
      return `count(${column})`
    default:
      return `${aggregate}(${column})`
  }
}

/** Output column name of a measure. */
export function measureKey(ref: MeasureRef): string {
  return `${ref.key}_${ref.aggregate}`
}

function toNumber(value: DbValue | undefined): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return null
}

export interface WidgetOptions<Ctx> {
  readonly db: ReportClient
  /** Passed to the dataset's `scope`. */
  readonly ctx: Ctx
}

/**
 * Runs a widget over a dataset: `{ columns, rows }`. One row per dimension combination (or one row when no
 * dimension is asked), ordered by `sort` (output keys) else by the dimensions, at most `limit` rows.
 */
export async function widgetQuery<Ctx>(dataset: Dataset<Ctx>, request: WidgetRequest, options: WidgetOptions<Ctx>): Promise<WidgetResult> {
  const { db } = options
  const dialect = db.dialect
  const q = (name: string): string => dialect.quoteIdentifier(name)
  const dimensionKeys = Object.keys(dataset.dimensions)
  const measureKeys = Object.keys(dataset.measures)

  const columns: WidgetColumn[] = []
  const selects: string[] = []
  const groups: string[] = []
  const seen = new Set<string>()
  for (const ask of request.dimensions ?? []) {
    const dimension = own(dataset.dimensions, ask.key)
    if (dimension === undefined) throw unknownField(`Unknown dimension "${ask.key}" in dataset "${dataset.name}".`, ask.key, dimensionKeys)
    if (seen.has(ask.key)) throw new FactoriaError('FCT_E042', 'Validation failed.', { expose: true, issues: [{ pointer: '#/dimensions', detail: `dimension "${ask.key}" is listed twice` }] })
    seen.add(ask.key)
    const column = q(`${DERIVED}.${dimension.column}`)
    let expression = column
    if (ask.grain !== undefined) {
      if (!(dimension.grains ?? []).includes(ask.grain)) throw unknownField(`Dimension "${ask.key}" has no grain "${String(ask.grain)}".`, `${ask.key}.${String(ask.grain)}`, dimension.grains ?? [])
      expression = grainSql(dialect, column, ask.grain)
    }
    selects.push(`${expression} as ${q(ask.key)}`)
    groups.push(expression)
    columns.push({ key: ask.key, kind: 'dimension', ...(ask.grain === undefined ? {} : { grain: ask.grain }) })
  }

  if (request.measures.length === 0) throw new FactoriaError('FCT_E042', 'Validation failed.', { expose: true, issues: [{ pointer: '#/measures', detail: 'ask for at least one measure' }] })
  const ratios: { readonly key: string; readonly numerator: string; readonly denominator: string }[] = []
  const selected = new Set<string>()
  const selectMeasure = (ref: MeasureRef, measure: { readonly column: string }): void => {
    const key = measureKey(ref)
    if (selected.has(key)) return
    selected.add(key)
    selects.push(`${aggregateSql(q(`${DERIVED}.${measure.column}`), ref.aggregate)} as ${q(key)}`)
  }
  for (const ref of request.measures) {
    const measure = own(dataset.measures, ref.key)
    if (measure === undefined) throw unknownField(`Unknown measure "${ref.key}" in dataset "${dataset.name}".`, ref.key, measureKeys)
    if ('ratio' in measure) {
      // A ratio is numerator / denominator of two column measures, divided after aggregation; the
      // aggregate named in the request is ignored, and the output column is the ratio's key.
      const [numerator, denominator] = measure.ratio
      for (const part of [numerator, denominator]) {
        selectMeasure(part, dataset.measures[part.key] as { readonly column: string })
      }
      ratios.push({ key: ref.key, numerator: measureKey(numerator), denominator: measureKey(denominator) })
      columns.push({ key: ref.key, kind: 'measure' })
      continue
    }
    if (!AGGREGATES.has(ref.aggregate) || !measure.aggregates.includes(ref.aggregate)) throw unknownField(`Measure "${ref.key}" has no aggregate "${String(ref.aggregate)}".`, `${ref.key}.${String(ref.aggregate)}`, measure.aggregates)
    selectMeasure(ref, measure)
    columns.push({ key: measureKey(ref), kind: 'measure', aggregate: ref.aggregate })
  }

  const limit = request.limit ?? dataset.maxLimit
  if (!Number.isInteger(limit) || limit < 1) throw new FactoriaError('FCT_E042', 'Validation failed.', { expose: true, issues: [{ pointer: '#/limit', detail: 'must be a positive integer' }] })
  const capped = Math.min(limit, dataset.maxLimit)

  const outputKeys = new Set(columns.map((column) => column.key))
  const orderParts: string[] = []
  for (const [index, sort] of (request.sort ?? []).entries()) {
    if (!outputKeys.has(sort.key) || ratios.some((ratio) => ratio.key === sort.key)) throw unknownField(`Cannot sort by "${sort.key}": sort by a dimension or column measure of this widget.`, sort.key, [...outputKeys].filter((key) => !ratios.some((ratio) => ratio.key === key)))
    const dir = sort.dir ?? 'asc'
    if (dir !== 'asc' && dir !== 'desc') throw new FactoriaError('FCT_E042', 'Validation failed.', { expose: true, issues: [{ pointer: `#/sort/${index}/dir`, detail: 'must be asc or desc' }] })
    orderParts.push(`${q(sort.key)} ${dir}`)
  }
  if (orderParts.length === 0) orderParts.push(...columns.filter((column) => column.kind === 'dimension').map((column) => `${q(column.key)} asc`))

  // The rows: the dataset scope (always applied first), soft deletes and the declared filters, all built by
  // the query builder. Its compiled SELECT is used whole, as a derived table: the SQL text is never edited.
  // The scope is ONE parenthesised group: soft deletes and filters below narrow every branch of an orWhere() in it.
  const scope = dataset.scope
  let rowsQuery: QueryBuilder = scope === undefined ? db.from(dataset.table) : db.from(dataset.table).whereGroup((group) => scope(group, options.ctx))
  if (dataset.softDeletes !== undefined) rowsQuery = rowsQuery.whereNull(`${dataset.table}.${dataset.softDeletes}`)
  if (dataset.filters !== undefined) rowsQuery = applyParsed(dataset.filters, rowsQuery, await parseFilters(dataset.filters, request.filters), dialect)
  else if (request.filters !== undefined && Object.keys(request.filters).length > 0) throw unknownField(`Dataset "${dataset.name}" declares no filters.`, Object.keys(request.filters)[0]!, [])
  // Only the base table's columns, so a join the scope adds cannot shadow them.
  const inner = rowsQuery.select(`${dataset.table}.*`).toSQL()
  const alias = dialect.subqueryAlias?.(q(DERIVED)) ?? `as ${q(DERIVED)}`
  let sql = `select ${selects.join(', ')} from (${inner.sql}) ${alias}`
  if (groups.length > 0) sql += ` group by ${groups.join(', ')}`
  if (orderParts.length > 0) sql += ` order by ${orderParts.join(', ')}`
  const bindings: DbValue[] = [...inner.bindings]
  if (dialect.paginate !== undefined) sql = dialect.paginate(sql, capped, undefined, (value) => {
    bindings.push(value)
    return dialect.placeholder(bindings.length - 1)
  }, orderParts.length > 0)
  else {
    bindings.push(capped)
    sql += ` limit ${dialect.placeholder(bindings.length - 1)}`
  }
  const result = await db.query(sql, bindings)

  const rows = result.rows.map((row: Row) => {
    const out: Record<string, DbValue> = {}
    for (const column of columns) {
      const ratio = ratios.find((candidate) => candidate.key === column.key)
      if (ratio !== undefined) {
        const numerator = toNumber(row[ratio.numerator])
        const denominator = toNumber(row[ratio.denominator])
        out[column.key] = numerator === null || denominator === null || denominator === 0 ? null : numerator / denominator
      } else out[column.key] = column.kind === 'measure' ? (toNumber(row[column.key]) ?? (row[column.key] ?? null)) : (row[column.key] ?? null)
    }
    return out
  })
  return { columns, rows }
}

/** One KPI value: the first measure of the first row (null when the widget returned no row). */
export function toKpi(result: WidgetResult, key?: string): number | null {
  const column = key ?? result.columns.find((candidate) => candidate.kind === 'measure')?.key
  if (column === undefined) return null
  const value = result.rows[0]?.[column]
  return typeof value === 'number' ? value : value === null || value === undefined ? null : Number(value)
}

/** Chart series: labels from the first dimension, one series per measure. */
export function toSeries(result: WidgetResult): ChartSeries {
  const dimension = result.columns.find((column) => column.kind === 'dimension')
  const measures = result.columns.filter((column) => column.kind === 'measure')
  return {
    labels: result.rows.map((row) => (dimension === undefined ? '' : String(row[dimension.key] ?? ''))),
    series: measures.map((measure) => ({
      key: measure.key,
      name: measure.key,
      data: result.rows.map((row) => {
        const value = row[measure.key]
        return value === null || value === undefined ? null : Number(value)
      }),
    })),
  }
}
