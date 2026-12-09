/**
 * startup metric: boots a sample app (http + database on SQLite + orm, 50 routes) in a
 * fresh process N times and prints the median time from process start to "ready", plus how many
 * modules were loaded. CI prints the numbers; `--check` fails above the budget.
 *
 * It also proves the lazy-loading rule: the server-engine client libraries (`pg`, `mysql2`) are never
 * loaded by an app that uses SQLite.
 *
 *   node scripts/startup-metric.ts [--runs 7] [--check]
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { join, resolve } from 'node:path'

/** Budget (proposal, ADR 0008 style): median boot ≤ 1500 ms on CI runners. */
export const BUDGET_MS = 1500

const root = resolve(import.meta.dirname, '..')
const work = join(root, '.startup-metric')
const runsFlag = process.argv.indexOf('--runs')
const runs = runsFlag === -1 ? 7 : Number(process.argv[runsFlag + 1])

const pkg = (name: string): string => JSON.stringify(join(root, 'packages', name, 'src', 'index.ts'))

function writeApp(): string {
  rmSync(work, { recursive: true, force: true })
  mkdirSync(work, { recursive: true })
  const routes = Array.from({ length: 50 }, (_, index) => `  router.get('/r${index}/:id', ({ params }) => ({ id: params.id, n: ${index} }))`).join('\n')
  const file = join(work, 'boot.ts')
  writeFileSync(
    file,
    `import { registerHooks } from 'node:module'
const started = performance.now()
const loaded = new Set<string>()
registerHooks({ resolve(specifier, context, next) { loaded.add(specifier); return next(specifier, context) } })
const { createApp } = await import(${pkg('core')})
const { http, createHttpServer } = await import(${pkg('http')})
const { database, sqlite } = await import(${pkg('database')})
const { orm } = await import(${pkg('orm')})
const app = createApp({ name: 'startup', environment: 'production', debug: false, processEnv: {}, plugins: [http(), database({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }), orm()] })
await app.run()
const router = app.container.make('http.router')
${routes}
const server = await createHttpServer(app, { host: '127.0.0.1', port: 0 })
await server.listen()
const ready = performance.now()
await app.shutdown('done')
const clients = [...loaded].filter((s) => s === 'pg' || s === 'mysql2' || s.startsWith('mysql2/'))
console.log(JSON.stringify({ readyMs: ready - started, uptimeMs: process.uptime() * 1000, modules: loaded.size, clients }))
`,
  )
  return file
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

if (import.meta.main) {
  const file = writeApp()
  try {
    const samples: { uptimeMs: number; modules: number; clients: string[] }[] = []
    for (let index = 0; index < runs; index++) {
      const output = execFileSync(process.execPath, ['--no-warnings', file], { cwd: root, encoding: 'utf8' })
      samples.push(JSON.parse(output.trim().split('\n').at(-1)!))
    }
    // Process uptime at "ready" includes Node's own startup: what an operator waits for.
    const result = {
      runs,
      medianBootMs: Math.round(median(samples.map((sample) => sample.uptimeMs))),
      modulesResolved: samples[0]!.modules,
      serverClientsLoaded: samples[0]!.clients,
      budgetMs: BUDGET_MS,
    }
    const ok = result.medianBootMs <= BUDGET_MS && result.serverClientsLoaded.length === 0
    console.log(JSON.stringify({ ...result, withinBudget: ok }, null, 2))
    if (process.argv.includes('--check') && !ok) process.exitCode = 1
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
