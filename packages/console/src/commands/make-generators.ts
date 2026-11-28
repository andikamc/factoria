import { FactoriaError } from '@factoria-js/core'
import { defineCommand } from '../command.ts'
import { projectRoot, writeNewFiles } from '../fs-util.ts'
import { camel, classStyleName, kebab, kebabName, pascal } from '../naming.ts'
import type { Output } from '../contracts.ts'

function report(output: Output, root: string, written: readonly string[], what: string): number {
  output.result({ root, files: written })
  output.success(`Created ${what}:`)
  for (const file of written) output.line(`  ${file}`)
  return 0
}

/** Plural for a route prefix: `post` → `posts`, `category` → `categories`; already-plural names stay. */
function plural(slug: string): string {
  if (slug.endsWith('s')) return slug
  if (slug.endsWith('y') && !/[aeiou]y$/.test(slug)) return `${slug.slice(0, -1)}ies`
  return `${slug}s`
}

// ─── make:controller ────────────────────────────────────────────────────────

export const makeControllerCommand = defineCommand('make:controller', {
  description: 'Create a controller (app/controllers/<name>.ts) and its test',
  args: [{ name: 'name', description: 'Controller name (e.g. Post or BlogPost)', required: true }],
  run({ args, cwd, output }) {
    const { slug, base } = classStyleName(args.name, 'Controller', 'controller')
    const resource = plural(slug)
    const variable = `${camel(slug)}Controller`
    const root = projectRoot(cwd)
    const written = writeNewFiles(root, {
      [`app/controllers/${slug}.ts`]: `import { defineController, get } from '@factoria-js/http'

/** ${base} controller: mounted with \`router.controller(${variable})\` (routes are named "${resource}.<key>"). */
export const ${variable} = defineController(${JSON.stringify(resource)}, {
  prefix: ${JSON.stringify(`/${resource}`)},
  routes: {
    index: get('/', () => ({ data: [] as unknown[] })),
  },
})
`,
      [`tests/${slug}-controller.test.ts`]: `import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { ${variable} } from '../app/controllers/${slug}.ts'

describe(${JSON.stringify(`${base} controller`)}, () => {
  it('lists ${resource}', async () => {
    await using testApp = await createTestApp({
      plugins: [http()],
      routes: (router) => router.controller(${variable}),
    })
    const response = await testApp.http.get(${JSON.stringify(`/${resource}`)})
    response.assertStatus(200)
    assert.deepEqual(response.json(), { data: [] })
  })
})
`,
    })
    return report(output, root, written, `controller ${base}`)
  },
})

// ─── make:middleware ────────────────────────────────────────────────────────

export const makeMiddlewareCommand = defineCommand('make:middleware', {
  description: 'Create a middleware (app/middleware/<name>.ts) and its test',
  args: [{ name: 'name', description: 'Middleware name in kebab-case (e.g. request-id)', required: true }],
  run({ args, cwd, output }) {
    const name = kebabName(args.name, 'middleware')
    const variable = camel(name)
    const header = `x-${name}`
    const root = projectRoot(cwd)
    const written = writeNewFiles(root, {
      [`app/middleware/${name}.ts`]: `import type { Middleware } from '@factoria-js/http'

/** Runs around every request it is attached to; call \`next()\` to continue down the chain. */
export const ${variable}: Middleware = async (_ctx, next) => {
  const response = await next()
  const headers = new Headers(response.headers)
  headers.set(${JSON.stringify(header)}, 'on')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}
`,
      [`tests/${name}-middleware.test.ts`]: `import { describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { ${variable} } from '../app/middleware/${name}.ts'

describe(${JSON.stringify(`${name} middleware`)}, () => {
  it('wraps the response', async () => {
    await using testApp = await createTestApp({
      plugins: [http()],
      server: { middleware: [${variable}] },
      routes: (router) => router.get('/ping', () => 'pong'),
    })
    const response = await testApp.http.get('/ping')
    response.assertStatus(200).assertHeader(${JSON.stringify(header)}, 'on')
  })
})
`,
    })
    return report(output, root, written, `middleware ${name}`)
  },
})

// ─── make:command ───────────────────────────────────────────────────────────

export const makeCommandCommand = defineCommand('make:command', {
  description: 'Create a console command (app/commands/<name>.ts) and its test',
  args: [{ name: 'name', description: 'Command name, parts joined by ":" (e.g. report:daily)', required: true }],
  run({ args, cwd, output }) {
    const name = String(args.name ?? '').trim()
    if (!/^[a-z][a-z0-9-]*(:[a-z0-9-]+)*$/.test(name)) {
      throw new FactoriaError('FCT_E061', `Invalid command name "${name}". Use lowercase parts joined by ":" (e.g. report:daily).`)
    }
    const slug = name.replaceAll(':', '-')
    const variable = `${camel(name)}Command`
    const root = projectRoot(cwd)
    const written = writeNewFiles(root, {
      [`app/commands/${slug}.ts`]: `import { defineCommand } from '@factoria-js/console'

/** Register it with \`extend.command(${variable})\` in a plugin or provider. */
export const ${variable} = defineCommand(${JSON.stringify(name)}, {
  description: ${JSON.stringify(`Run ${name}`)},
  run({ output }) {
    output.result({ ok: true })
    output.success(${JSON.stringify(`${name} finished`)})
    return 0
  },
})
`,
      [`tests/${slug}-command.test.ts`]: `import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createKernel } from '@factoria-js/console'
import { ${variable} } from '../app/commands/${slug}.ts'

describe(${JSON.stringify(`${name} command`)}, () => {
  it('runs and reports success', async () => {
    let stdout = ''
    const kernel = createKernel({ stdout: { write: (chunk) => void (stdout += chunk) }, stderr: { write: () => undefined } })
    kernel.register(${variable})
    assert.equal(await kernel.run([${JSON.stringify(name)}, '--json']), 0)
    assert.deepEqual(JSON.parse(stdout), { ok: true })
  })
})
`,
    })
    return report(output, root, written, `command ${name}`)
  },
})

// ─── make:backfill ──────────────────────────────────────────────────────────

export const makeBackfillCommand = defineCommand('make:backfill', {
  description: 'Create a data-repair command (app/commands/backfill-<name>.ts): dry run by default, --apply writes',
  args: [{ name: 'name', description: 'Backfill name (e.g. OrderTotals)', required: true }],
  run({ args, cwd, output }) {
    const { slug, base } = classStyleName(args.name, 'Backfill', 'backfill')
    const name = `backfill:${slug}`
    const variable = `${camel(slug)}Backfill`
    const root = projectRoot(cwd)
    const written = writeNewFiles(root, {
      [`app/commands/backfill-${slug}.ts`]: `import { defineBackfill } from '@factoria-js/console'

/**
 * ${base}: \`fct ${name}\` counts and walks the rows (dry run); \`fct ${name} --apply\` writes.
 * Register it with \`extend.command(${variable})\` in a plugin or provider.
 *
 * Rules: select only keys in \`scope\` (never load all ids), write set-based in \`apply\` (one statement per chunk),
 * and keep \`apply\` safe to run twice: a failed run resumes with \`--after <cursor>\`.
 * Replace the table and the repair below with yours.
 */

/** \`--id\` values as a SQL condition with bound placeholders (never interpolated), or nothing without \`--id\`. */
function onlyIds(ids: readonly string[]): { readonly sql: string; readonly bindings: number[] } {
  if (ids.length === 0) return { sql: '', bindings: [] }
  return { sql: \` and id in (\${ids.map(() => '?').join(', ')})\`, bindings: ids.map(Number) }
}

export const ${variable} = defineBackfill({
  name: ${JSON.stringify(name)},
  description: ${JSON.stringify(`Repair ${base}`)},
  chunkSize: 500,
  async count({ db, scope }) {
    const only = onlyIds(scope.ids)
    const { rows } = await db!.rawQuery<{ n: number }>(\`select count(*) as n from items where fixed = 0\${only.sql}\`, only.bindings)
    return Number(rows[0]?.n ?? 0)
  },
  async scope({ db, scope }, after, size) {
    // --id goes into the WHERE (bound values), so LIMIT counts only matching rows and no chunk comes back empty early.
    const only = onlyIds(scope.ids)
    const { rows } = await db!.rawQuery<{ id: number }>(\`select id from items where fixed = 0\${only.sql} and id > ? order by id limit ?\`, [...only.bindings, after ?? 0, size])
    return rows.map((row) => Number(row.id))
  },
  async apply({ db }, ids) {
    const { rowCount } = await db!.rawQuery(\`update items set fixed = 1 where id in (\${ids.map(() => '?').join(', ')})\`, ids)
    return rowCount
  },
})
`,
      [`tests/backfill-${slug}.test.ts`]: `import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createKernel } from '@factoria-js/console'
import { createDatabaseManager, database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { ${variable} } from '../app/commands/backfill-${slug}.ts'

// Each kernel run boots the app again, so the rows live in a file, not in :memory:.
const dir = mkdtempSync(join(tmpdir(), 'backfill-'))
after(() => rmSync(dir, { recursive: true, force: true }))

async function seeded(rows: number) {
  const config = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, \`\${rows}-\${Math.random()}.db\`) }) } })
  const db = createDatabaseManager(config)
  await db.rawQuery('create table items (id integer primary key, fixed integer not null default 0)')
  for (let id = 1; id <= rows; id++) await db.from('items').insert({ id, fixed: 0 })
  const run = async (...argv: string[]) => {
    let stdout = ''
    const kernel = createKernel({
      stdout: { write: (chunk) => void (stdout += chunk) },
      stderr: { write: () => undefined },
      loadConfig: async () => ({ name: 'backfill-test', plugins: [database(config)] }),
    })
    kernel.register(${variable})
    const code = await kernel.run([${JSON.stringify(name)}, '--json', ...argv])
    return { code, result: JSON.parse(stdout) as { ok: boolean; total: number; processed: number; changed: number; cursor: number | null } }
  }
  const fixed = async () => Number((await db.rawQuery<{ n: number }>('select count(*) as n from items where fixed = 1')).rows[0]?.n)
  return { db, run, fixed }
}

describe(${JSON.stringify(name)}, () => {
  it('a dry run counts and writes nothing; --apply writes', async () => {
    const { db, run, fixed } = await seeded(7)
    const dry = await run()
    assert.equal(dry.code, 0)
    assert.equal(dry.result.total, 7)
    assert.equal(await fixed(), 0)
    const applied = await run('--apply', '--chunk-size', '3')
    assert.equal(applied.code, 0)
    assert.equal(applied.result.changed, 7)
    assert.equal(await fixed(), 7)
    await db.close()
  })

  it('--after resumes after a cursor', async () => {
    const { db, run, fixed } = await seeded(5)
    const resumed = await run('--apply', '--after', '3')
    assert.equal(resumed.result.processed, 2)
    assert.equal(await fixed(), 2)
    await db.close()
  })
})
`,
    })
    return report(output, root, written, `backfill ${name}`)
  },
})

// ─── make:provider ──────────────────────────────────────────────────────────

export const makeProviderCommand = defineCommand('make:provider', {
  description: 'Create a provider (app/providers/<name>.ts) and its test',
  args: [{ name: 'name', description: 'Provider name (e.g. Mail or BlogSearch)', required: true }],
  run({ args, cwd, output }) {
    const { slug, base } = classStyleName(args.name, 'Provider', 'provider')
    const variable = `${camel(slug)}Provider`
    const providerName = `app/${slug}`
    const root = projectRoot(cwd)
    const written = writeNewFiles(root, {
      [`app/providers/${slug}.ts`]: `import { defineProvider } from '@factoria-js/core'

/** List it under \`providers\` in factoria.config.ts. \`register\` binds services; \`boot\` may use them. */
export const ${variable} = defineProvider({
  name: ${JSON.stringify(providerName)},
  register(_app) {
    // Bind services here: app.container.singleton('name', () => …)
  },
  boot({ logger }) {
    logger.debug(${JSON.stringify(`${base} provider booted`)})
  },
})
`,
      [`tests/${slug}-provider.test.ts`]: `import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createTestApp } from '@factoria-js/testing'
import { ${variable} } from '../app/providers/${slug}.ts'

describe(${JSON.stringify(`${base} provider`)}, () => {
  it('registers and boots with the app', async () => {
    await using testApp = await createTestApp({ providers: [${variable}] })
    const loaded = testApp.app.plugins.find((entry) => entry.name === ${JSON.stringify(providerName)})
    assert.equal(loaded?.kind, 'provider')
  })
})
`,
    })
    return report(output, root, written, `provider ${base}`)
  },
})

// ─── make:test ──────────────────────────────────────────────────────────────

export const makeTestCommand = defineCommand('make:test', {
  description: 'Create a test file (tests/<name>.test.ts) that boots the app with createTestApp',
  args: [{ name: 'name', description: 'Test name in kebab-case (e.g. checkout)', required: true }],
  run({ args, cwd, output }) {
    const name = kebabName(args.name, 'test')
    const root = projectRoot(cwd)
    const written = writeNewFiles(root, {
      [`tests/${name}.test.ts`]: `import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'

describe(${JSON.stringify(pascal(name))}, () => {
  it('boots the app', async () => {
    await using testApp = await createTestApp({
      plugins: [http()],
      routes: (router) => router.get('/ping', () => 'pong'),
    })
    const response = await testApp.http.get('/ping')
    response.assertStatus(200)
    assert.equal(response.text, 'pong')
  })
})
`,
    })
    return report(output, root, written, `test ${kebab(name)}`)
  },
})
