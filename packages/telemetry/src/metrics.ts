import { monitorEventLoopDelay } from 'node:perf_hooks'

/** Label values for one sample; a missing label is rendered as the empty string. */
export type LabelValues = Readonly<Record<string, string | number>>

/** Upper bounds (seconds) of the duration histograms, matching the usual Prometheus HTTP buckets. */
export const DURATION_BUCKETS: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]

/** Escapes a label value for the Prometheus text format (backslash, double quote, newline). */
function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

/** `{a="x",b="y"}`, or nothing when there are no labels. */
function labelText(pairs: readonly (readonly [string, string])[]): string {
  if (pairs.length === 0) return ''
  return `{${pairs.map(([name, value]) => `${name}="${escapeLabel(value)}"`).join(',')}}`
}

/** A metric family: its name, help text, type and the label names every sample carries. */
export abstract class Family {
  readonly name: string
  readonly help: string
  readonly type: 'counter' | 'gauge' | 'histogram'
  readonly labelNames: readonly string[]

  constructor(name: string, help: string, type: 'counter' | 'gauge' | 'histogram', labelNames: readonly string[]) {
    this.name = name
    this.help = help
    this.type = type
    this.labelNames = labelNames
  }

  /** The label values in declared order; the key that identifies one series. */
  protected labelsOf(values: LabelValues): string[] {
    return this.labelNames.map((name) => String(values[name] ?? ''))
  }

  /** The sample lines of this family, without the HELP and TYPE header. */
  protected abstract samples(): string[]

  /** The family in Prometheus text format 0.0.4. */
  render(): string[] {
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} ${this.type}`, ...this.samples()]
  }

  /** The label pairs of one series, paired with their names. */
  protected pairsOf(labels: readonly string[]): [string, string][] {
    return this.labelNames.map((name, index) => [name, labels[index] ?? ''])
  }
}

/** A counter or gauge: one number per label set. Exported so the public `Counter` and `Gauge` can extend it in declarations. */
export abstract class Scalar extends Family {
  private readonly series = new Map<string, { readonly labels: string[]; value: number }>()

  /** Sets the value of one series. */
  set(values: LabelValues, value: number): void {
    const labels = this.labelsOf(values)
    this.series.set(JSON.stringify(labels), { labels, value })
  }

  /** Adds `by` to one series. */
  protected add(values: LabelValues, by: number): void {
    const labels = this.labelsOf(values)
    const key = JSON.stringify(labels)
    const current = this.series.get(key)
    if (current === undefined) this.series.set(key, { labels, value: by })
    else current.value += by
  }

  protected samples(): string[] {
    return [...this.series.values()].map(({ labels, value }) => `${this.name}${labelText(this.pairsOf(labels))} ${value}`)
  }
}

/** A monotonically increasing counter. */
export class Counter extends Scalar {
  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    super(name, help, 'counter', labelNames)
  }

  /** Increases one series by `by` (default 1). */
  inc(values: LabelValues = {}, by = 1): void {
    this.add(values, by)
  }
}

/** A value that can go up and down. */
export class Gauge extends Scalar {
  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    super(name, help, 'gauge', labelNames)
  }

  /** Increases one series by `by` (default 1). */
  inc(values: LabelValues = {}, by = 1): void {
    this.add(values, by)
  }

  /** Decreases one series by `by` (default 1). */
  dec(values: LabelValues = {}, by = 1): void {
    this.add(values, -by)
  }
}

interface HistogramSeries {
  readonly labels: string[]
  /** Cumulative counts: `counts[i]` is the number of observations `<= buckets[i]`. */
  readonly counts: number[]
  sum: number
  count: number
}

/** A histogram with fixed upper bounds; renders `_bucket`, `_sum` and `_count` samples. */
export class Histogram extends Family {
  readonly buckets: readonly number[]
  private readonly series = new Map<string, HistogramSeries>()

  constructor(name: string, help: string, labelNames: readonly string[], buckets: readonly number[]) {
    super(name, help, 'histogram', labelNames)
    this.buckets = buckets
  }

  /** Records one observation in seconds for one label set. */
  observe(values: LabelValues, value: number): void {
    const labels = this.labelsOf(values)
    const key = JSON.stringify(labels)
    const entry = this.series.get(key) ?? { labels, counts: this.buckets.map(() => 0), sum: 0, count: 0 }
    this.series.set(key, entry)
    this.buckets.forEach((bound, index) => {
      if (value <= bound) entry.counts[index] = (entry.counts[index] ?? 0) + 1
    })
    entry.sum += value
    entry.count += 1
  }

  protected samples(): string[] {
    const lines: string[] = []
    for (const { labels, counts, sum, count } of this.series.values()) {
      const pairs = this.pairsOf(labels)
      this.buckets.forEach((bound, index) => {
        lines.push(`${this.name}_bucket${labelText([...pairs, ['le', String(bound)]])} ${counts[index] ?? 0}`)
      })
      lines.push(`${this.name}_bucket${labelText([...pairs, ['le', '+Inf']])} ${count}`)
      lines.push(`${this.name}_sum${labelText(pairs)} ${sum}`)
      lines.push(`${this.name}_count${labelText(pairs)} ${count}`)
    }
    return lines
  }
}

/** Holds metric families and renders them; `beforeRender` hooks refresh values such as process gauges. */
export class Registry {
  private readonly families: Family[] = []
  private readonly hooks: (() => void)[] = []

  /** Adds a family and returns it, so it can be kept in a variable. */
  add<F extends Family>(family: F): F {
    this.families.push(family)
    return family
  }

  /** Runs `hook` before every render. */
  beforeRender(hook: () => void): void {
    this.hooks.push(hook)
  }

  /** All families in Prometheus text format 0.0.4. */
  render(): string {
    for (const hook of this.hooks) hook()
    return `${this.families.flatMap((family) => family.render()).join('\n')}\n`
  }
}

/** The metrics the tracing channels feed. */
export interface Metrics {
  readonly httpDuration: Histogram
  readonly httpActive: Gauge
  readonly dbDuration: Histogram
  readonly jobDuration: Histogram
}

/** Registers the framework metric families in `registry`. */
export function createMetrics(registry: Registry): Metrics {
  return {
    httpDuration: registry.add(new Histogram('http_server_request_duration_seconds', 'Duration of HTTP server requests, by route pattern.', ['method', 'route', 'status_code'], DURATION_BUCKETS)),
    httpActive: registry.add(new Gauge('http_server_active_requests', 'HTTP server requests in progress.')),
    dbDuration: registry.add(new Histogram('db_client_operation_duration_seconds', 'Duration of database operations.', ['system', 'operation'], DURATION_BUCKETS)),
    jobDuration: registry.add(new Histogram('job_duration_seconds', 'Duration of job runs, by outcome.', ['queue', 'job', 'outcome'], DURATION_BUCKETS)),
  }
}

/**
 * Adds CPU, memory and event-loop gauges, refreshed on each scrape. Returns the function that stops
 * the event-loop sampler.
 */
export function addProcessMetrics(registry: Registry): () => void {
  const cpu = registry.add(new Counter('process_cpu_seconds_total', 'User and system CPU time used by the process, in seconds.'))
  const rss = registry.add(new Gauge('process_resident_memory_bytes', 'Resident set size of the process, in bytes.'))
  const heap = registry.add(new Gauge('nodejs_heap_used_bytes', 'Used V8 heap, in bytes.'))
  const loopP99 = registry.add(new Gauge('nodejs_eventloop_delay_p99_seconds', 'Event-loop delay since the last scrape, 99th percentile.'))
  const loopMean = registry.add(new Gauge('nodejs_eventloop_delay_mean_seconds', 'Event-loop delay since the last scrape, mean.'))
  const delay = monitorEventLoopDelay({ resolution: 20 })
  delay.enable()
  registry.beforeRender(() => {
    const usage = process.cpuUsage()
    cpu.set({}, (usage.user + usage.system) / 1e6)
    const memory = process.memoryUsage()
    rss.set({}, memory.rss)
    heap.set({}, memory.heapUsed)
    const sampled = delay.count > 0
    loopP99.set({}, sampled ? delay.percentile(99) / 1e9 : 0)
    loopMean.set({}, sampled ? delay.mean / 1e9 : 0)
    delay.reset()
  })
  return () => delay.disable()
}
