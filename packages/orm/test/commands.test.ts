import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createKernel } from '@factoria-js/console'
import { database, sqlite } from '@factoria-js/database'
import { orm } from '../src/index.ts'

const ORM = resolve(import.meta.dirname, '../src/index.ts')
const DATABASE = resolve(import.meta.dirname, '../../database/src/index.ts')

/** `fct make:migration --diff` and `make:model` through the real console kernel. */
describe('ORM commands', () => {
  let dir: string

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'fct-orm-'))
    mkdirSync(join(dir, 'models'))
    mkdirSync(join(dir, 'migrations'))
  })

  after(() => rmSync(dir, { recursive: true, force: true }))

  const plugins = () => [
    database({ default: 'main', connections: { main: sqlite({ file: join(dir, 'app.db') }) } }, { migrations: join(dir, 'migrations') }),
    orm({ models: join(dir, 'models'), migrations: join(dir, 'migrations') }),
  ]

  async function fct(argv: string[]) {
    let out = ''
    let err = ''
    const kernel = createKernel({
      cwd: dir,
      env: {},
      stdout: { write: (chunk) => (out += chunk) },
      stderr: { write: (chunk) => (err += chunk) },
      loadConfig: () => Promise.resolve({ plugins: plugins() }),
      confirm: () => Promise.resolve(false),
    })
    return { code: await kernel.run(argv), out, err }
  }

  const writeModel = (columns: string): void => {
    writeFileSync(
      join(dir, 'models', 'invoice.ts'),
      `import { Model, col } from '${ORM}'\nexport class Invoice extends Model.define('invoices', {\n  id: col.increments(),\n${columns}\n}) {}\n`,
    )
  }

  /** Points generated migrations at the workspace package (apps import '@factoria-js/database'). */
  const relink = (): void => {
    for (const file of readdirSync(join(dir, 'migrations'))) {
      const path = join(dir, 'migrations', file)
      writeFileSync(path, readFileSync(path, 'utf8').replace("'@factoria-js/database'", `'${DATABASE}'`))
    }
  }

  it('--diff creates the table, then one migration per added column', async () => {
    writeModel(`  number: col.string(20).unique(),\n  total: col.integer(),`)
    const created = await fct(['make:migration', 'create_invoices', '--diff'])
    assert.equal(created.code, 0, created.err)
    assert.equal(readdirSync(join(dir, 'migrations')).length, 1)
    relink()
    assert.equal((await fct(['migrate'])).code, 0)

    const none = await fct(['make:migration', '--diff'])
    assert.match(none.out, /match; no migration written/)
    assert.equal(readdirSync(join(dir, 'migrations')).length, 1)

    // Add one column to the model: --diff writes exactly one migration that adds it.
    writeModel(`  number: col.string(20).unique(),\n  total: col.integer(),\n  paidOn: col.date().nullable(),`)
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 1100)) // distinct timestamp in the file name
    const added = await fct(['make:migration', 'add_paid_on', '--diff', '--json'])
    assert.equal(added.code, 0, added.err)
    const files = readdirSync(join(dir, 'migrations')).toSorted()
    assert.equal(files.length, 2)
    const source = readFileSync(join(dir, 'migrations', files[1]!), 'utf8')
    assert.equal((source.match(/addColumn/g) ?? []).length, 1)
    assert.match(source, /t\.date\("paid_on"\)\.nullable\(\)/)
    assert.doesNotMatch(source, /createTable/)
    relink()
    assert.equal((await fct(['migrate'])).code, 0)
    assert.match((await fct(['make:migration', '--diff'])).out, /match/)
  })

  it('make:model writes a model that compiles, and --migration its table', async () => {
    const result = await fct(['make:model', 'LineItem', '--migration', '--json'])
    assert.equal(result.code, 0, result.err)
    const written = JSON.parse(result.out.trim()).written as string[]
    assert.equal(written.length, 2)
    const model = readFileSync(join(dir, 'models', 'line_item.ts'), 'utf8')
    assert.match(model, /export class LineItem extends Model\.define\('line_items'/)
    assert.equal((await fct(['make:model', 'lineItem'])).code, 1, 'a non-PascalCase name is refused')
    assert.equal((await fct(['make:model', 'LineItem'])).code, 1, 'an existing file is never overwritten')
  })
})
