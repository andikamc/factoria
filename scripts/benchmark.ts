/**
 * benchmark (internal only): throughput and memory of the sample API.
 *
 * The requirement names `node:bench`, but Node 26.13 has no such module (`ERR_UNKNOWN_BUILTIN_MODULE`, tested),
 * so this uses `perf_hooks` and `process.memoryUsage()`. It starts the sample API on a real socket and
 * drives it with `fetch` from the same process at a fixed concurrency. Results are printed as JSON for
 * trend tracking; there is no pass/fail budget yet (a regression budget needs CI history first).
 *
 *   node scripts/benchmark.ts [--seconds 5] [--concurrency 32]
 *   node scripts/benchmark.ts --pictures 10000 [--distinct 10000]
 */
import { stat, mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'

const root = resolve(import.meta.dirname, '..')
const arg = (name: string, fallback: number): number => {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : Number(process.argv[index + 1])
}
const seconds = arg('seconds', 5)
const concurrency = arg('concurrency', 32)
const pictureCount = arg('pictures', 0)
if (pictureCount > 0) {
  console.log(JSON.stringify(await benchmarkPictures(pictureCount, arg('distinct', pictureCount)), null, 2))
  process.exit(0)
}

const { createApp } = await import(resolve(root, 'packages/core/src/index.ts'))
const { http, createHttpServer } = await import(resolve(root, 'packages/http/src/index.ts'))
const { database, sqlite } = await import(resolve(root, 'packages/database/src/index.ts'))
const { schema } = await import(resolve(root, 'packages/validator/src/index.ts'))

const app = createApp({ name: 'bench', environment: 'production', debug: false, processEnv: {}, plugins: [http(), database({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })] })
await app.run()
const db = app.container.make('db')
await db.rawQuery('create table items (id integer primary key, name text, score integer)')
for (let index = 1; index <= 100; index++) await db.from('items').insert({ id: index, name: `item ${index}`, score: index * 3 })

const router = app.container.make('http.router')
router.get('/ping', () => 'pong')
router.get('/items/:id', { params: schema.object({ id: schema.coerceNumber().int() }) }, ({ params }: { params: { id: number } }) => db.from('items').where('id', params.id).firstOrFail())
router.post('/echo', { body: schema.object({ name: schema.string(), tags: schema.array(schema.string()) }) }, ({ body }: { body: unknown }) => body)

const server = await createHttpServer(app, { host: '127.0.0.1', port: 0 })
const address = await server.listen()
const base = `http://127.0.0.1:${address.port}`

interface Scenario {
  readonly name: string
  request(): Promise<Response>
}
const scenarios: readonly Scenario[] = [
  { name: 'GET /ping (text)', request: () => fetch(`${base}/ping`) },
  { name: 'GET /items/:id (validated params + SQLite query)', request: () => fetch(`${base}/items/${1 + Math.floor(Math.random() * 100)}`) },
  { name: 'POST /echo (JSON body + schema)', request: () => fetch(`${base}/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"a","tags":["x","y"]}' }) },
]

async function measure(scenario: Scenario): Promise<Record<string, unknown>> {
  const loop = monitorEventLoopDelay({ resolution: 10 })
  loop.enable()
  const latencies: number[] = []
  let errors = 0
  const end = performance.now() + seconds * 1000
  const rssBefore = process.memoryUsage().rss
  const worker = async (): Promise<void> => {
    while (performance.now() < end) {
      const started = performance.now()
      const response = await scenario.request()
      await response.arrayBuffer()
      if (!response.ok) errors++
      latencies.push(performance.now() - started)
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
  loop.disable()
  const sorted = latencies.toSorted((a, b) => a - b)
  const at = (q: number): number => Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!.toFixed(2))
  return {
    scenario: scenario.name,
    requests: latencies.length,
    requestsPerSecond: Math.round(latencies.length / seconds),
    errors,
    latencyMs: { p50: at(0.5), p95: at(0.95), p99: at(0.99) },
    eventLoopDelayP99Ms: Number((loop.percentile(99) / 1e6).toFixed(2)),
    rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    rssGrowthMb: Math.round((process.memoryUsage().rss - rssBefore) / 1024 / 1024),
  }
}

try {
  const results = []
  for (const scenario of scenarios) results.push(await measure(scenario))
  console.log(JSON.stringify({ node: process.version, seconds, concurrency, results }, null, 2))
} finally {
  await server.close(2000)
  await app.shutdown('benchmark done')
}

/** Writes `count` rows twice: links only (baseline), then the same rows with pictures. Replaces the HTTP run. */
async function benchmarkPictures(count: number, distinct: number): Promise<Record<string, unknown>> {
  const { createWorkbook } = await import(resolve(root, 'packages/spreadsheet/src/index.ts'))
  const { pngBytes } = await import(resolve(root, 'packages/spreadsheet/test/helpers.ts'))
  const directory = await mkdtemp(join(tmpdir(), 'fct-bench-pictures-'))
  try {
    const pngs: Buffer[] = []
    for (let i = 0; i < distinct; i++) pngs.push(pngBytes(16 + (i % 32), 16 + (Math.floor(i / 32) % 32), Math.floor(i / 1024) % 256))
    const columns = [
      { key: 'store', header: 'Toko' },
      { key: 'photo', header: 'Foto', width: 11 },
    ]
    const baselinePath = join(directory, 'baseline.xlsx')
    const baselineStart = performance.now()
    const baseline = createWorkbook(baselinePath, {})
    const baselineSheet = baseline.addWorksheet('Kunjungan', { columns })
    for (let i = 0; i < count; i++) {
      await baselineSheet.addRow({ store: `S${i}`, photo: { text: 'Lihat foto', hyperlink: `https://cdn.example/${i}.png` } })
    }
    await baseline.close()
    const baselineMs = performance.now() - baselineStart
    const baselineRss = process.resourceUsage().maxRSS

    const picturesPath = join(directory, 'pictures.xlsx')
    const picturesStart = performance.now()
    const book = createWorkbook(picturesPath, { pictures: { maxCount: count, maxBytes: 256 * 1024 * 1024, spoolDir: directory } })
    const sheet = book.addWorksheet('Kunjungan', { columns })
    for (let i = 0; i < count; i++) {
      await sheet.addRow({ store: `S${i}`, photo: { picture: { bytes: pngs[i % distinct] }, link: `https://cdn.example/${i}.png`, text: 'Lihat foto' } })
    }
    const { pictures } = await book.close()
    const picturesMs = performance.now() - picturesStart
    const picturesRss = process.resourceUsage().maxRSS
    const { size } = await stat(picturesPath)

    return {
      node: process.version,
      pictures: count,
      distinct,
      baseline: { ms: Math.round(baselineMs), peakRssMb: Math.round(baselineRss / 1024) },
      withPictures: { ms: Math.round(picturesMs), peakRssMb: Math.round(picturesRss / 1024), fileBytes: size, result: pictures },
      addedMs: Math.round(picturesMs - baselineMs),
      note: 'peakRssMb is the process peak so far; the pictures run comes second, so its value includes the baseline.',
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
