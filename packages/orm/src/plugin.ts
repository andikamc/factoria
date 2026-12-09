import { mkdirSync, readdirSync, statSync, writeFileSync } from '@factoria-js/support/fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { EncrypterToken, definePlugin } from '@factoria-js/core'
import { snakeCase } from '@factoria-js/support'
import type { AppContext } from '@factoria-js/core'
import type { ModelCtor, OrmPluginOptions } from './contracts.ts'
import { diffSchema, isEmptyDiff, renderMigration } from './diff.ts'
import { relationsOf, useDatabase } from './model.ts'
import { useEncrypter } from './encryption.ts'
import { OrmRuntimeToken } from './runtime.ts'
import { pruneModels } from './prune.ts'

function isModel(value: unknown): value is ModelCtor {
  return typeof value === 'function' && typeof (value as { definition?: { table?: unknown } }).definition?.table === 'string'
}

/** Model classes from the option, or every exported model of every file in the models directory. */
async function loadModels(app: AppContext, option: OrmPluginOptions['models']): Promise<ModelCtor[]> {
  if (Array.isArray(option)) return [...option]
  const directory = resolve(app.rootDir, typeof option === 'string' ? option : 'app/models')
  let files: string[]
  try {
    files = readdirSync(directory).filter((file) => (file.endsWith('.ts') || file.endsWith('.js')) && !file.endsWith('.d.ts') && !file.endsWith('.test.ts')).toSorted()
  } catch {
    return []
  }
  const models: ModelCtor[] = []
  for (const file of files) {
    // The file's mtime busts the ESM cache, so a model edited in the same process (fct serve --watch, tests) is re-read.
    const path = join(directory, file)
    const module = (await import(`${pathToFileURL(path).href}?v=${statSync(path).mtimeMs}`)) as Record<string, unknown>
    for (const value of Object.values(module)) if (isModel(value) && !models.includes(value)) models.push(value)
  }
  return models
}

/** `20261104123000` in UTC, so migration names sort by creation time. */
function pad(value: number, size = 2): string {
  return String(value).padStart(size, '0')
}

function stamp(): string {
  const now = Temporal.Now.zonedDateTimeISO('UTC')
  return `${pad(now.year, 4)}${pad(now.month)}${pad(now.day)}${pad(now.hour)}${pad(now.minute)}${pad(now.second)}`
}

interface CommandContextLike {
  readonly args: Readonly<Record<string, string | string[] | undefined>>
  readonly flags: Readonly<Record<string, unknown>>
  readonly output: {
    line(text?: string): void
    table(rows: readonly Readonly<Record<string, unknown>>[], columns?: readonly string[]): void
    success(text: string): void
    warn(text: string): void
    error(text: string): void
    result(data: unknown): void
  }
  app(): Promise<AppContext>
}

const ormPlugin = definePlugin<OrmPluginOptions | undefined>({
  name: '@factoria-js/orm',
  requires: { plugins: ['@factoria-js/database'] },
  boot({ container, app, logger, config, extend }) {
    const options = config ?? {}
    // Lazy loading throws outside production so N+1 queries surface in dev and tests.
    const db = container.make('db')
    const lazyLoading: 'throw' | 'log' = options.lazyLoading ?? (app.env === 'production' ? 'log' : 'throw')
    // Scoped to this app's container, so two apps in one process keep their own database and logger.
    container.instance(OrmRuntimeToken, { db, lazyLoading, logger })
    // Module-level fallback for code running outside container.run() (standalone use, tests).
    useDatabase(db, { lazyLoading, logger })
    // Encrypted columns use the app encrypter; a deterministic column needs its blindIndexes (FCT_E024 otherwise).
    useEncrypter(container.make(EncrypterToken))

    // Built as a variable (structural console command): a literal would hit excess-property checks on CommandLike.
    const makeMigration = {
      kind: 'command' as const,
      name: 'make:migration',
      description: 'Write a migration (with --diff: from the difference between models and the database)',
      definition: {
        description: 'Write a migration (with --diff: from the difference between models and the database)',
        args: [{ name: 'name', description: 'Migration name, e.g. add_slug_to_posts', required: false }],
        flags: { diff: { type: 'boolean', description: 'Compare model schemas with the database' } },
        async run(context: CommandContextLike) {
          const current = await context.app()
          const directory = resolve(current.rootDir, options.migrations ?? 'database/migrations')
          const name = (typeof context.args.name === 'string' ? context.args.name : 'diff').replaceAll(/[^a-z0-9_]/gi, '_').toLowerCase()
          let source: string
          if (context.flags.diff === true) {
            const diff = await diffSchema(current.container.make('db'), await loadModels(current, options.models))
            for (const { table, columns } of diff.unknownColumns) context.output.warn(`${table}: column(s) ${columns.join(', ')} exist in the database but in no model; they are not dropped.`)
            if (isEmptyDiff(diff)) {
              context.output.line('Models and database match; no migration written.')
              context.output.result({ written: null, diff })
              return 0
            }
            source = renderMigration(diff)
          } else {
            source = "import { defineMigration } from '@factoria-js/database'\n\nexport default defineMigration({\n  up({ schema }) {},\n  down({ schema }) {},\n})\n"
          }
          mkdirSync(directory, { recursive: true })
          const file = join(directory, `${stamp()}_${name}.ts`)
          writeFileSync(file, source, { flag: 'wx' })
          const shown = isAbsolute(file) ? relative(current.rootDir, file) : file
          context.output.success(`Created ${shown}`)
          context.output.result({ written: shown })
          return 0
        },
      },
    }
    extend.command(makeMigration)

    const makeModel = {
      kind: 'command' as const,
      name: 'make:model',
      description: 'Write a model class (and with --migration, its create-table migration)',
      definition: {
        description: 'Write a model class (and with --migration, its create-table migration)',
        args: [{ name: 'name', description: 'Model class name, e.g. Invoice', required: true }],
        flags: { migration: { type: 'boolean', description: 'Also write the create-table migration' } },
        async run(context: CommandContextLike) {
          const current = await context.app()
          const raw = typeof context.args.name === 'string' ? context.args.name : ''
          if (!/^[A-Z][A-Za-z0-9]*$/.test(raw)) {
            context.output.error(`"${raw}" is not a model class name: use PascalCase, e.g. Invoice.`)
            return 1
          }
          const table = `${snakeCase(raw)}s`
          const directory = resolve(current.rootDir, typeof options.models === 'string' ? options.models : 'app/models')
          mkdirSync(directory, { recursive: true })
          const file = join(directory, `${snakeCase(raw)}.ts`)
          writeFileSync(
            file,
            `import { Model, col } from '@factoria-js/orm'\n\nexport class ${raw} extends Model.define('${table}', {\n  id: col.increments(),\n  createdAt: col.timestamp().autoCreate(),\n  updatedAt: col.timestamp().autoUpdate(),\n}) {}\n`,
            { flag: 'wx' },
          )
          const written = [relative(current.rootDir, file)]
          if (context.flags.migration === true) {
            const migrations = resolve(current.rootDir, options.migrations ?? 'database/migrations')
            mkdirSync(migrations, { recursive: true })
            const migration = join(migrations, `${stamp()}_create_${table}.ts`)
            const diff = { createTables: [{ table, columns: [
              { name: 'id', type: 'increments', nullable: false, unique: false, primary: true },
              { name: 'created_at', type: 'timestamptz', nullable: false, unique: false, primary: false },
              { name: 'updated_at', type: 'timestamptz', nullable: false, unique: false, primary: false },
            ] }], addColumns: [], unknownColumns: [] } as const
            writeFileSync(migration, renderMigration(diff as never), { flag: 'wx' })
            written.push(relative(current.rootDir, migration))
          }
          for (const path of written) context.output.success(`Created ${path}`)
          context.output.result({ written })
          return 0
        },
      },
    }
    extend.command(makeModel)

    const modelShow = {
      kind: 'command' as const,
      name: 'model:show',
      description: 'Show a model: table, columns, relations, soft deletes',
      definition: {
        description: 'Show a model: table, columns, relations, soft deletes',
        args: [{ name: 'model', description: 'Model class name, e.g. Invoice', required: true }],
        async run(context: CommandContextLike) {
          const current = await context.app()
          const models = await loadModels(current, options.models)
          const wanted = typeof context.args.model === 'string' ? context.args.model : ''
          const model = models.find((candidate) => (candidate as unknown as { name: string }).name === wanted)
          if (model === undefined) {
            context.output.error(`No model named "${wanted}". Known: ${models.map((candidate) => (candidate as unknown as { name: string }).name).join(', ') || 'none'}.`)
            return 1
          }
          const definition = model.definition
          const columns = Object.entries(definition.columns).map(([attribute, meta]) => ({ attribute, column: meta.column ?? snakeCase(attribute), type: meta.type, nullable: meta.nullable, unique: meta.unique, primary: meta.primary }))
          const relations = relationsOf(model).map((relation) => ({ name: relation.name, kind: relation.kind, model: (relation.target as unknown as { name: string }).name }))
          context.output.line(`${wanted} → ${definition.table}${definition.softDeletes === undefined ? '' : ` (soft deletes: ${definition.softDeletes})`}`)
          context.output.table(columns, ['attribute', 'column', 'type', 'nullable', 'unique', 'primary'])
          if (relations.length > 0) context.output.table(relations, ['name', 'kind', 'model'])
          context.output.result({ model: wanted, table: definition.table, softDeletes: definition.softDeletes ?? null, columns, relations })
          return 0
        },
      },
    }
    extend.command(modelShow)

    const modelPrune = {
      kind: 'command' as const,
      name: 'model:prune',
      description: 'Delete the rows matched by the prune rules (schedule it daily)',
      definition: {
        description: 'Delete the rows matched by the prune rules (schedule it daily)',
        async run(context: CommandContextLike) {
          const rules = options.prune ?? []
          if (rules.length === 0) {
            context.output.line('No prune rules: pass orm({ prune: [prunable(Model, (q) => …)] }).')
            context.output.result({ deleted: {} })
            return 0
          }
          await context.app()
          const deleted = await pruneModels(rules)
          for (const [table, count] of Object.entries(deleted)) context.output.success(`Pruned ${count} row(s) from ${table}`)
          context.output.result({ deleted })
          return 0
        },
      },
    }
    extend.command(modelPrune)
  },
})

/**
 * The `@factoria-js/orm` plugin: connects models to the `'db'` binding of `database()` and adds
 * `fct make:migration [--diff]`. List it after `database()` in `factoria.config.ts`.
 */
export function orm(options?: OrmPluginOptions) {
  return ormPlugin(options)
}
