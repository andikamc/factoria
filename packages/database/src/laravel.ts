/**
 * Imports Laravel migrations. Reads the `Schema::create`, `Schema::table`,
 * `Schema::dropIfExists` and `Schema::drop` calls of each `up()` / `down()` and writes Factoria
 * migrations. It parses the Blueprint subset Laravel apps use most; anything else becomes a
 * `// TODO(laravel)` line in the output and is listed in `unsupported`, so nothing is dropped silently.
 * This is a text converter, not a PHP interpreter: logic around the calls (ifs, loops) is not run.
 */

export interface LaravelImportResult {
  /** Factoria migration source, `export default defineMigration({...})`. */
  readonly source: string
  /** Statements that were not converted, with the line they came from. */
  readonly unsupported: readonly string[]
}

interface Call {
  readonly name: string
  readonly args: readonly (string | number | boolean | null | readonly unknown[])[]
}

/** `$table->string('email', 100)->nullable()->unique();` → [{string,[email,100]},{nullable},{unique}] */
function parseChain(statement: string): Call[] | undefined {
  const calls: Call[] = []
  let rest = statement.trim()
  if (!rest.startsWith('$table')) return undefined
  rest = rest.slice('$table'.length)
  const call = /^\s*->\s*([A-Za-z_]\w*)\s*\(/
  for (;;) {
    const match = call.exec(rest)
    if (match === null) break
    rest = rest.slice(match[0].length)
    const { args, remaining } = parseArgs(rest)
    if (args === undefined) return undefined
    calls.push({ name: match[1]!, args })
    rest = remaining
  }
  return rest.trim() === '' ? calls : undefined
}

function parseArgs(input: string): { args: Call['args'] | undefined; remaining: string } {
  const args: Call['args'][number][] = []
  let rest = input
  for (;;) {
    rest = rest.trimStart()
    if (rest.startsWith(')')) return { args, remaining: rest.slice(1) }
    const value = parseValue(rest)
    if (value === undefined) return { args: undefined, remaining: rest }
    args.push(value.value)
    rest = value.remaining.trimStart()
    if (rest.startsWith(',')) rest = rest.slice(1)
    else if (!rest.startsWith(')')) return { args: undefined, remaining: rest }
  }
}

function parseValue(input: string): { value: Call['args'][number]; remaining: string } | undefined {
  const string = /^(['"])((?:\\.|(?!\1).)*)\1/.exec(input)
  if (string !== null) return { value: string[2]!.replace(/\\(['"\\])/g, '$1'), remaining: input.slice(string[0].length) }
  const number = /^-?\d+(?:\.\d+)?/.exec(input)
  if (number !== null) return { value: Number(number[0]), remaining: input.slice(number[0].length) }
  const keyword = /^(true|false|null)\b/i.exec(input)
  if (keyword !== null) return { value: keyword[1]!.toLowerCase() === 'null' ? null : keyword[1]!.toLowerCase() === 'true', remaining: input.slice(keyword[0].length) }
  if (input.startsWith('[')) {
    const items: unknown[] = []
    let rest = input.slice(1)
    for (;;) {
      rest = rest.trimStart()
      if (rest.startsWith(']')) return { value: items, remaining: rest.slice(1) }
      const item = parseValue(rest)
      if (item === undefined) return undefined
      items.push(item.value)
      rest = item.remaining.trimStart()
      if (rest.startsWith(',')) rest = rest.slice(1)
    }
  }
  return undefined
}

/** Splits a closure body into statements at top-level `;`, ignoring `;` inside strings. */
function statements(body: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = []
  let current = ''
  let quote: string | undefined
  let line = 1
  let startLine = 1
  for (let index = 0; index < body.length; index++) {
    const char = body[index]!
    if (char === '\n') line++
    if (quote !== undefined) {
      current += char
      if (char === '\\') current += body[++index] ?? ''
      else if (char === quote) quote = undefined
      continue
    }
    if (char === "'" || char === '"') quote = char
    if (char === '/' && body[index + 1] === '/') {
      while (index < body.length && body[index] !== '\n') index++
      line++
      continue
    }
    if (char === ';') {
      if (current.trim() !== '') out.push({ text: current.trim(), line: startLine })
      current = ''
      startLine = line
      continue
    }
    if (current.trim() === '') startLine = line
    current += char
  }
  return out
}

/** The text between the brace that opens at `from` and its partner. */
function block(source: string, from: number): { body: string; end: number } | undefined {
  const open = source.indexOf('{', from)
  if (open < 0) return undefined
  let depth = 0
  let quote: string | undefined
  for (let index = open; index < source.length; index++) {
    const char = source[index]!
    if (quote !== undefined) {
      if (char === '\\') index++
      else if (char === quote) quote = undefined
      continue
    }
    if (char === "'" || char === '"') quote = char
    else if (char === '{') depth++
    else if (char === '}' && --depth === 0) return { body: source.slice(open + 1, index), end: index + 1 }
  }
  return undefined
}

const js = (value: unknown): string => JSON.stringify(value)

/** One `$table->…` chain as Factoria builder code, or undefined when it cannot be expressed. */
function convertColumn(table: string, calls: Call[], mode: 'create' | 'alter'): { code: string[]; after: string[] } | undefined {
  const [head, ...modifiers] = calls
  if (head === undefined) return undefined
  const name = head.args[0]
  const after: string[] = []
  let column: string | undefined
  const str = (value: unknown): string => js(String(value))
  switch (head.name) {
    case 'id':
    case 'bigIncrements':
      column = `t.bigIncrements(${name === undefined ? '' : str(name)})`
      break
    case 'increments':
      column = `t.increments(${name === undefined ? '' : str(name)})`
      break
    case 'string':
    case 'char':
      column = `t.string(${str(name)}${head.args[1] === undefined ? '' : `, ${Number(head.args[1])}`})`
      break
    case 'text':
    case 'mediumText':
    case 'longText':
      column = `t.text(${str(name)})`
      break
    case 'integer':
    case 'unsignedInteger':
    case 'tinyInteger':
    case 'smallInteger':
    case 'unsignedTinyInteger':
    case 'unsignedSmallInteger':
      column = `t.integer(${str(name)})`
      break
    case 'bigInteger':
    case 'unsignedBigInteger':
      column = `t.bigInteger(${str(name)})`
      break
    case 'foreignId':
      column = `t.bigInteger(${str(name)})`
      break
    case 'decimal':
      column = `t.decimal(${str(name)}${head.args[1] === undefined ? '' : `, ${Number(head.args[1])}`}${head.args[2] === undefined ? '' : `, ${Number(head.args[2])}`})`
      break
    case 'float':
    case 'double':
      column = `t.float(${str(name)})`
      break
    case 'boolean':
      column = `t.boolean(${str(name)})`
      break
    case 'json':
    case 'jsonb':
      column = `t.json(${str(name)})`
      break
    case 'uuid':
    case 'foreignUuid':
      column = `t.uuid(${str(name)})`
      break
    case 'binary':
      column = `t.binary(${str(name)})`
      break
    case 'date':
      column = `t.date(${str(name)})`
      break
    case 'dateTime':
      column = `t.datetime(${str(name)})`
      break
    case 'timestamp':
    case 'timestampTz':
    case 'dateTimeTz':
      column = `t.timestamptz(${str(name)})`
      break
    case 'timestamps':
    case 'timestampsTz':
      // Laravel's timestamps are nullable.
      return { code: ["t.timestamptz('created_at').nullable()", "t.timestamptz('updated_at').nullable()"], after }
    case 'softDeletes':
    case 'softDeletesTz':
      return { code: [`t.timestamptz(${str(name ?? 'deleted_at')}).nullable()`], after }
    case 'rememberToken':
      return { code: ["t.string('remember_token', 100).nullable()"], after }
    case 'enum':
      column = `t.string(${str(name)}, 255)`
      break
    case 'index':
    case 'unique': {
      const columns = Array.isArray(name) ? name.map(String) : [String(name)]
      after.push(`schema.createIndex(${js(table)}, ${js(columns)}, { unique: ${head.name === 'unique'}${head.args[1] === undefined ? '' : `, name: ${str(head.args[1])}`}${mode === 'alter' ? ', concurrently: true' : ''} })`)
      return { code: [], after }
    }
    case 'dropColumn': {
      const columns = Array.isArray(name) ? name.map(String) : head.args.map(String)
      return { code: [], after: columns.map((columnName) => `schema.dropColumn(${js(table)}, ${js(columnName)})`) }
    }
    case 'renameColumn':
      return { code: [], after: [`schema.renameColumn(${js(table)}, ${str(name)}, ${str(head.args[1])})`] }
    case 'dropIndex':
    case 'dropUnique':
      return { code: [], after: [`schema.dropIndex(${js(table)}, ${str(name)})`] }
    default:
      return undefined
  }
  let references: { table: string; column: string; onDelete?: string } | undefined
  for (const modifier of modifiers) {
    switch (modifier.name) {
      case 'nullable':
        if (modifier.args[0] !== false) column += '.nullable()'
        break
      case 'unique':
        column += '.unique()'
        break
      case 'index':
        after.push(`schema.createIndex(${js(table)}, [${str(name)}]${mode === 'alter' ? ', { concurrently: true }' : ''})`)
        break
      case 'primary':
        column += '.primary()'
        break
      case 'default':
        column += `.default(${js(modifier.args[0])})`
        break
      case 'unsigned':
      case 'comment':
      case 'after':
      case 'charset':
      case 'collation':
      case 'useCurrent':
      case 'useCurrentOnUpdate':
        break
      case 'constrained': {
        const target = modifier.args[0] === undefined ? `${String(name).replace(/_id$/, '')}s` : String(modifier.args[0])
        references = { table: target, column: String(modifier.args[1] ?? 'id') }
        break
      }
      case 'references':
        references = { table: references?.table ?? '', column: String(modifier.args[0]) }
        break
      case 'on':
        references = { table: String(modifier.args[0]), column: references?.column ?? 'id' }
        break
      case 'cascadeOnDelete':
        if (references) references.onDelete = 'cascade'
        break
      case 'nullOnDelete':
        if (references) references.onDelete = 'set null'
        break
      case 'restrictOnDelete':
        if (references) references.onDelete = 'restrict'
        break
      case 'onDelete':
        if (references) references.onDelete = String(modifier.args[0]).toLowerCase()
        break
      default:
        return undefined
    }
  }
  if (references !== undefined) column += `.references(${js(references.table)}, ${js(references.column)}${references.onDelete === undefined ? '' : `, ${js(references.onDelete)}`})`
  return { code: [column], after }
}

function convertBody(body: string, unsupported: string[]): string[] {
  const out: string[] = []
  const schemaCall = /Schema::(create|table|dropIfExists|drop)\s*\(\s*(['"])([^'"]+)\2/g
  let match: RegExpExecArray | null
  while ((match = schemaCall.exec(body)) !== null) {
    const [, kind, , table] = match as unknown as [string, string, string, string]
    if (kind === 'drop' || kind === 'dropIfExists') {
      out.push(`schema.${kind === 'drop' ? 'dropTable' : 'dropTableIfExists'}(${js(table)})`)
      continue
    }
    const closure = block(body, match.index + match[0].length)
    if (closure === undefined) {
      unsupported.push(`Schema::${kind}('${table}') without a closure`)
      continue
    }
    schemaCall.lastIndex = closure.end
    const columns: string[] = []
    const after: string[] = []
    for (const statement of statements(closure.body)) {
      const calls = parseChain(statement.text)
      const converted = calls === undefined ? undefined : convertColumn(table, calls, kind === 'create' ? 'create' : 'alter')
      if (converted === undefined) {
        unsupported.push(`${table}: ${statement.text.replace(/\s+/g, ' ')}`)
        columns.push(`// TODO(laravel): ${statement.text.replace(/\s+/g, ' ')}`)
        continue
      }
      columns.push(...converted.code)
      after.push(...converted.after)
    }
    const real = columns.filter((line) => !line.startsWith('//'))
    if (kind === 'create') out.push(`schema.createTable(${js(table)}, (t) => {\n${columns.map((line) => `      ${line}`).join('\n')}\n    })`)
    else if (real.length > 0) out.push(`schema.addColumn(${js(table)}, (t) => {\n${columns.map((line) => `      ${line}`).join('\n')}\n    })`)
    else out.push(...columns)
    out.push(...after)
  }
  return out
}

/** Indents statements into the generated up()/down() bodies. */
function render(lines: readonly string[]): string {
  return lines.map((line) => `    ${line}`).join('\n')
}

/** Converts the PHP source of one Laravel migration. */
export function importLaravelMigration(php: string): LaravelImportResult {
  const unsupported: string[] = []
  const section = (name: 'up' | 'down'): string[] => {
    const at = new RegExp(`function\\s+${name}\\s*\\(`).exec(php)
    if (at === null) return []
    const body = block(php, at.index)
    return body === undefined ? [] : convertBody(body.body, unsupported)
  }
  const up = section('up')
  const down = section('down')
  const source = `// Imported from a Laravel migration by fct db:import-laravel. Review the TODO lines.
import { defineMigration } from '@factoria-js/database'

export default defineMigration({
  up({ schema }) {
${render(up)}
  },
  down({ schema }) {
${render(down)}
  },
})
`
  return { source, unsupported }
}

/** `2024_01_01_000000_create_users_table.php` → `2024_01_01_000000_create_users_table.ts` (keeps Laravel's order). */
export function laravelMigrationName(file: string): string {
  return file.replace(/\.php$/, '.ts')
}
