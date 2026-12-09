/**
 * Phase 0 spike: generate a fake app with 200 routes (20 controllers ×
 * 10 typed routes with params, query and body schemas, plus route codegen) and type-check it with
 * `tsc --extendedDiagnostics`. Prints the measured check time and instantiation count as JSON.
 *
 * It also generates 50 ORM models (10 columns each, a belongsTo to the previous model and a hasMany
 * to the next) with typed queries, eager loading and create() calls over each of them.
 *
 *   node scripts/typecheck-budget.ts            # measure
 *   node scripts/typecheck-budget.ts --check    # exit 1 when over budget (CI)
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { join, resolve } from 'node:path'

/** Budgets (proposal, ADR 0008). Check time is the full `tsc` wall time, not just the checker. */
export const BUDGET = { totalSeconds: 10, instantiations: 2_500_000 } as const

const root = resolve(import.meta.dirname, '..')
const work = join(root, '.typecheck-budget')
const CONTROLLERS = 20
const ROUTES_PER_CONTROLLER = 10
const MODELS = 50

function modelSource(index: number): string {
  const previous = index === 0 ? undefined : `M${index - 1}`
  const next = index === MODELS - 1 ? undefined : `M${index + 1}`
  const imports = [previous, next].filter((name): name is string => name !== undefined).map((name) => `import { ${name} } from './m${name.slice(1)}.ts'`)
  return `import { Model, col } from '@factoria-js/orm'
${imports.join('\n')}

export class M${index} extends Model.define('m${index}', {
  id: col.increments(),
  name: col.string(80),
  email: col.string().unique(),
  score: col.integer(),
  ratio: col.float().nullable(),
  active: col.boolean().default(true),
  bornOn: col.date().nullable(),
  meta: col.json().nullable(),
  parentId: col.integer().nullable(),
  createdAt: col.timestamp().autoCreate(),
}) {
${previous === undefined ? '' : `  parent = this.belongsTo(() => ${previous}, { foreignKey: 'parentId' })\n`}${next === undefined ? '' : `  children = this.hasMany(() => ${next}, { foreignKey: 'parentId' })\n`}  static active = this.scope((query) => query.where('active', true))
}

export async function use${index}() {
  const rows = await M${index}.query().apply(M${index}.active).where('score', '>', 10).orderBy('name')${next === undefined ? '' : ".with('children')"}.get()
  const created = await M${index}.create({ name: 'n', email: 'e', score: 1 })
  return [rows[0]?.name, created.createdAt${next === undefined ? '' : ', rows[0]?.children.length'}] as const
}
`
}

function controllerSource(index: number): string {
  const routes: string[] = []
  for (let route = 0; route < ROUTES_PER_CONTROLLER; route++) {
    const kind = route % 4
    if (kind === 0) routes.push(`    r${route}: get('/:id/item${route}', ({ params }) => ({ id: params.id, n: ${route} })),`)
    else if (kind === 1) routes.push(`    r${route}: get('/list${route}', { query: Query }, ({ query }) => ({ page: query.page, size: query.size })),`)
    else if (kind === 2) routes.push(`    r${route}: post('/:org/create${route}', { body: Body, response: Out }, ({ params, body }) => ({ id: params.org, name: body.name, email: body.email, passwordHash: 'x' })),`)
    else routes.push(`    r${route}: put('/:org/:id/update${route}', { body: Body }, ({ params, body, response }) => response.json({ ...params, ...body })),`)
  }
  return `import { defineController, get, post, put } from '@factoria-js/http'
import { schema } from '@factoria-js/validator'

const Query = schema.object({ page: schema.coerceNumber().int().min(1).default(1), size: schema.coerceNumber().int().max(100).default(20), q: schema.string().optional() })
const Body = schema.object({ name: schema.string().min(2), email: schema.string().email(), tags: schema.array(schema.string()).optional() })
const Out = schema.object({ id: schema.string(), name: schema.string(), email: schema.string() })

export default defineController('c${index}', {
  prefix: '/c${index}',
  routes: {
${routes.join('\n')}
  },
})
`
}

function generate(): void {
  rmSync(work, { recursive: true, force: true })
  mkdirSync(join(work, 'controllers'), { recursive: true })
  mkdirSync(join(work, 'models'), { recursive: true })
  for (let index = 0; index < MODELS; index++) writeFileSync(join(work, 'models', `m${index}.ts`), modelSource(index))
  const imports: string[] = []
  const names: string[] = []
  for (let index = 0; index < CONTROLLERS; index++) {
    writeFileSync(join(work, 'controllers', `c${index}.ts`), controllerSource(index))
    imports.push(`import c${index} from './controllers/c${index}.ts'`)
    names.push(`c${index}`)
  }
  // Route codegen for every route, so route() names and params are checked too.
  const registry: string[] = []
  for (let index = 0; index < CONTROLLERS; index++) {
    for (let route = 0; route < ROUTES_PER_CONTROLLER; route++) {
      const kind = route % 4
      const params = kind === 0 ? '{ id: string | number }' : kind === 1 ? '{}' : kind === 2 ? '{ org: string | number }' : '{ org: string | number; id: string | number }'
      registry.push(`    'c${index}.r${route}': ${params}`)
    }
  }
  writeFileSync(join(work, 'routes.d.ts'), `declare module '@factoria-js/http' {\n  interface RouteRegistry {\n${registry.join('\n')}\n  }\n}\nexport {}\n`)
  writeFileSync(
    join(work, 'app.ts'),
    `${imports.join('\n')}
import { createRouter, routeFrom } from '@factoria-js/http'

const router = createRouter()
for (const controller of [${names.join(', ')}]) router.controller(controller)
export const link = routeFrom(router, 'c7.r2', { org: 'acme' })
export const routes = router.list().length
`,
  )
  writeFileSync(join(work, 'tsconfig.json'), JSON.stringify({ extends: '../tsconfig.base.json', compilerOptions: { noEmit: true }, include: ['**/*.ts'] }, null, 2))
}

function measure(): { totalSeconds: number; checkSeconds: number; instantiations: number; types: number; files: number; routes: number; models: number } {
  const started = performance.now()
  // The JS entry, not node_modules/.bin/tsc: that shim is not executable on Windows.
  const output = execFileSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(work, 'tsconfig.json'), '--extendedDiagnostics'], { cwd: root, encoding: 'utf8' })
  const totalSeconds = (performance.now() - started) / 1000
  const number = (label: string): number => {
    const line = output.split('\n').find((candidate) => candidate.trimStart().startsWith(`${label}:`))
    return line === undefined ? Number.NaN : Number(line.split(':')[1]!.trim().replace(/[^0-9.]/g, ''))
  }
  return {
    totalSeconds: Number(totalSeconds.toFixed(2)),
    checkSeconds: number('Check time'),
    instantiations: number('Instantiations'),
    types: number('Types'),
    files: number('Files'),
    routes: CONTROLLERS * ROUTES_PER_CONTROLLER,
    models: MODELS,
  }
}

generate()
try {
  const result = measure()
  const over = result.totalSeconds > BUDGET.totalSeconds || result.instantiations > BUDGET.instantiations
  console.log(JSON.stringify({ ...result, budget: BUDGET, withinBudget: !over }, null, 2))
  if (process.argv.includes('--check') && over) process.exitCode = 1
} finally {
  // `--keep` leaves the generated app in .typecheck-budget/ for inspection.
  if (!process.argv.includes('--keep')) rmSync(work, { recursive: true, force: true })
}
