/**
 * Export-size benchmark and its CI gate. Measures how long a tracked export of `rows` rows takes and how
 * large the file is, then fails `--check` when the wall-clock time exceeds the budget: that is exactly the
 * number that regressed when ExcelJS was replaced (18.7 s for 230k rows), and the one that has to stay
 * small. Memory stays flat by construction; the 200k-row test in `packages/reports/test/exports.test.ts`
 * proves retained heap growth stays under 16 MiB, and this benchmark proves the time.
 *
 *   node scripts/export-benchmark.ts [--rows 200000] [--check]
 */
import { mkdtempSync } from '@factoria-js/support/fs'
import { rm as rmAsync } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { createApp } from '../packages/core/src/index.ts'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '../packages/database/src/index.ts'
import type { Row } from '../packages/database/src/index.ts'
import { local } from '../packages/storage/src/index.ts'
import { createQueue } from '../packages/queue/src/index.ts'
import { createExports, createExportTables, defineExport } from '../packages/reports/src/index.ts'
import { schema } from '../packages/validator/src/index.ts'

if (globalThis.gc === undefined) {
  setFlagsFromString('--expose-gc')
  globalThis.gc = runInNewContext('gc') as NonNullable<typeof globalThis.gc>
}

const rowsFlag = process.argv.indexOf('--rows')
const rows = rowsFlag === -1 ? 200_000 : Number(process.argv[rowsFlag + 1])

/** Budget in ms: 200k rows must finish in under 8 s on a CI runner (18.7 s was the old ExcelJS time). */
export const BUDGET_MS = 8_000

interface Metrics {
  readonly rows: number
  readonly ms: number
  readonly bytes: number
  readonly rowsPerSecond: number
  readonly heapGrowthMb: number
  readonly budgetMs: number
}

export function check(metrics: Metrics): string[] {
  const problems: string[] = []
  if (metrics.ms > metrics.budgetMs) problems.push(`time: ${metrics.ms} ms exceeds the ${metrics.budgetMs} ms budget`)
  if (metrics.heapGrowthMb > 16) problems.push(`heap growth: ${metrics.heapGrowthMb} MB exceeds 16 MB`)
  if (metrics.rows === 0 || metrics.bytes === 0) problems.push('the export wrote nothing')
  return problems
}

async function measure(): Promise<Metrics> {
  const dir = mkdtempSync(join(tmpdir(), 'fct-export-bench-'))
  const app = createApp({ name: 'export-bench', environment: 'production', debug: false, processEnv: {}, plugins: [] })
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  try {
    await createExportTables(manager)

    const many = defineExport({
      name: 'bench.csv',
      params: schema.object({}),
      columns: ['n', 'label'],
      query: () => ({
        async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
          for (let n = 0; n < rows; n++) yield { n, label: `row number ${n} with some padding text to make it wider` }
        },
      }),
    })
    const queue = createQueue({ driver: 'sync' })
    const exports = createExports({ database: () => manager, queue, disks: { local: local({ root: dir }) }, progressEvery: 50_000 })

    globalThis.gc?.()
    const before = process.memoryUsage().heapUsed
    let peak = before
    const timer = setInterval(() => {
      globalThis.gc?.()
      peak = Math.max(peak, process.memoryUsage().heapUsed)
    }, 100)
    const started = performance.now()
    const run = await exports.request(many, {}, { user: 1 })
    const ms = Math.round(performance.now() - started)
    clearInterval(timer)
    if (run.status !== 'done') throw new Error(`export ended with ${run.status}: ${run.error ?? 'no reason'}`)
    return {
      rows: run.rows,
      ms,
      bytes: run.bytes,
      rowsPerSecond: Math.round(run.rows / (ms / 1000)),
      heapGrowthMb: Math.round(((peak - before) / 1024 / 1024) * 10) / 10,
      budgetMs: BUDGET_MS,
    }
  } finally {
    await manager.close()
    await rmAsync(dir, { recursive: true, force: true })
    await app.shutdown('export benchmark done')
  }
}

if (import.meta.main) {
  const metrics = await measure()
  const problems = check(metrics)
  console.log(JSON.stringify({ ...metrics, withinBudget: problems.length === 0 }, null, 2))
  if (process.argv.includes('--check') && problems.length > 0) {
    console.error(`Export benchmark failed:\n${problems.map((line) => `  - ${line}`).join('\n')}`)
    process.exitCode = 1
  }
}
