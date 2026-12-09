import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before as beforeAll, describe, it } from 'node:test'
import { ERROR_CODES } from '@factoria-js/core'
import { CLAUDE_SETTINGS, GUARD_SCRIPT, MCP_JSON, mergeSettings } from '../src/agents/kit.ts'
import { buildDocsIndex, exportedSymbols, readmeSections } from '../src/docs/index.ts'
import { docsTools } from '../src/docs/tools.ts'
import { createKernel } from '../src/kernel.ts'

const packages = resolve(import.meta.dirname, '..', '..')
let project: string

/** A project whose node_modules/@factoria-js links to the workspace packages, like an installed app. */
beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), 'fct-docs-'))
  writeFileSync(join(project, 'package.json'), '{"name":"docs-test","private":true,"type":"module"}\n')
  mkdirSync(join(project, 'node_modules', '@factoria-js'), { recursive: true })
  for (const name of ['console', 'core', 'database', 'orm', 'http', 'storage']) symlinkSync(join(packages, name), join(project, 'node_modules', '@factoria-js', name), 'dir')
})
after(() => rmSync(project, { recursive: true, force: true }))

describe('docs index', () => {
  it('splits a README by heading, ignoring headings inside code blocks', () => {
    const sections = readmeSections('# @factoria-js/x\n\nIntro.\n\n## Install\n\nRun it.\n\n```ts\n## not a heading\n```\n\n### Deeper\n\nMore.\n')
    assert.deepEqual(
      sections.map((section) => section.title),
      ['Overview', 'Install', 'Install › Deeper'],
    )
    assert.match(sections[1]!.text, /## not a heading/)
  })

  it('reads exports with their doc comment and signature, without bodies', () => {
    const symbols = exportedSymbols(`/** Adds. */\nexport function add(a: number, b: number): number {\n  return a + b\n}\n\n/** Options. */\nexport interface Options {\n  /** Size. */\n  readonly size?: number\n}\nexport const LIMIT: number = 5\nconst hidden = 1\n`)
    assert.deepEqual(symbols.map((symbol) => [symbol.name, symbol.kind, symbol.doc]), [
      ['add', 'function', 'Adds.'],
      ['Options', 'interface', 'Options.'],
      ['LIMIT', 'const', ''],
    ])
    assert.equal(symbols[0]!.declaration, 'export function add(a: number, b: number): number')
    assert.match(symbols[1]!.declaration, /\/\*\* Size\. \*\/\n\s+readonly size\?: number/)
    assert.equal(symbols[2]!.declaration, 'export const LIMIT: number')
  })

  it('indexes the installed packages and finds guides, exports and error codes by meaning', () => {
    const index = buildDocsIndex({ root: project, errors: ERROR_CODES })
    assert.deepEqual(index.packages.map((pkg) => pkg.name), ['@factoria-js/console', '@factoria-js/core', '@factoria-js/database', '@factoria-js/http', '@factoria-js/orm', '@factoria-js/storage'])
    const ids = (query: string, options?: Parameters<typeof index.search>[1]) => index.search(query, options).map((hit) => hit.entry.id)
    assert.ok(ids('race safe upsert').some((id) => id.startsWith('@factoria-js/orm#')), 'the ORM guide section on upsert')
    assert.equal(ids('parseMultipart', { kind: 'api' })[0], '@factoria-js/http:parseMultipart')
    assert.equal(ids('FCT_E104')[0], 'FCT_E104')
    assert.equal(ids('deploy with docker', { kind: 'guide' })[0], 'how-to/deploy-docker#overview', 'the shipped how-to guides')
    assert.ok(ids('content disposition download name', { package: 'storage' }).length > 0)
    const [registry] = index.lookup('createConnectionRegistry')
    assert.equal(registry?.package, '@factoria-js/database')
    assert.match(registry!.text, /export function createConnectionRegistry\(options: ConnectionRegistryOptions = \{\}\): ConnectionRegistry/)
    assert.equal(registry!.source, 'node_modules/@factoria-js/database/src/index.ts')
    // A method is found through the interface that declares it.
    assert.ok(index.lookup('putFile').some((entry) => entry.id === '@factoria-js/storage:Disk'), 'putFile is a method of Disk')
  })

  it('fct docs prints ranked results, one entry, and an export, with --json for agents', async () => {
    const lines: string[] = []
    const run = (argv: string[]) => createKernel({ cwd: project, stdout: { write: (text: string) => lines.push(text) } as never, stderr: { write: () => true } as never }).run(argv)
    assert.equal(await run(['docs', 'race', 'safe', 'upsert', '--json']), 0)
    const search = JSON.parse(lines.join('')) as { results: { id: string; excerpt: string }[] }
    assert.ok(search.results.length > 0 && search.results.every((result) => result.excerpt.length <= 281))
    lines.length = 0
    assert.equal(await run(['docs', '--api', 'parseMultipart']), 0)
    assert.match(lines.join(''), /Parses a `multipart\/form-data` request body/)
    lines.length = 0
    assert.equal(await run(['docs', '--read', 'FCT_E104', '--json']), 0)
    assert.equal((JSON.parse(lines.join('')) as { id: string }).id, 'FCT_E104')
  })
})

const toolMap = () => new Map(docsTools(project).map((tool) => [tool.name, tool]))
const read = (file_path: string) => ({ tool_name: 'Read', tool_input: { file_path } })
const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } })

describe('MCP docs tools', () => {

  it('docs_search, docs_read, api_lookup and explain_error answer from the installed packages', () => {
    const map = toolMap()
    assert.deepEqual([...map.keys()], ['docs_search', 'docs_read', 'api_lookup', 'explain_error'])
    const search = map.get('docs_search')!.run({ query: 'stream rows from a large query', package: 'database' }) as { results: { id: string; package: string }[] }
    assert.ok(search.results.length > 0 && search.results.every((result) => result.package === '@factoria-js/database'))
    const entry = map.get('docs_read')!.run({ id: search.results[0]!.id }) as { text: string }
    assert.ok(entry.text.length > 0)
    const api = map.get('api_lookup')!.run({ symbol: 'createConnectionRegistry' }) as { results: { package: string }[] }
    assert.equal(api.results[0]!.package, '@factoria-js/database')
    assert.throws(() => map.get('api_lookup')!.run({ symbol: 'createConnectionRegistr' }), /Closest: createConnectionRegistry/)
    assert.equal((map.get('explain_error')!.run({ code: 'fct_e104' }) as { code: string }).code, 'FCT_E104')
  })

  it('are served by fct mcp next to the app tools', async () => {
    const { createMcpHandler } = await import('../../mcp/src/server.ts')
    const handle = createMcpHandler({ app: { name: 'docs-test', container: { has: () => false } } as never, tools: docsTools(project) as never })
    const listed = (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) as { result: { tools: { name: string }[] } }
    assert.ok(['docs_search', 'docs_read', 'api_lookup', 'explain_error'].every((name) => listed.result.tools.some((tool) => tool.name === name)))
    const called = (await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'docs_search', arguments: { query: 'parseMultipart' } } })) as { result: { isError: boolean; structuredContent: { results: { id: string }[] } } }
    assert.equal(called.result.isError, false)
    assert.equal(called.result.structuredContent.results[0]!.id, '@factoria-js/http:parseMultipart')
  })
})

/** The guard's answer for one agent, parsed; `{}` when it prints nothing (an allow for Claude Code and Codex). */
const answer = (script: string, agent: string, event: unknown) => {
  const result = spawnSync(process.execPath, [script, '--agent', agent], { input: JSON.stringify(event), env: { ...process.env, CLAUDE_PROJECT_DIR: project, FACTORIA_ALLOW_SOURCE: '' }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout === '' ? {} : (JSON.parse(result.stdout) as Record<string, unknown>)
}

describe('agent docs guard (Claude Code PreToolUse hook)', () => {
  let script: string
  beforeAll(() => {
    script = join(project, 'guard.mjs')
    writeFileSync(script, GUARD_SCRIPT)
  })
  const decide = (event: unknown, env: Record<string, string> = {}): 'deny' | 'allow' => {
    const result = spawnSync(process.execPath, [script, '--agent', 'claude'], { input: typeof event === 'string' ? event : JSON.stringify(event), env: { ...process.env, CLAUDE_PROJECT_DIR: project, FACTORIA_ALLOW_SOURCE: '', ...env }, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout === '' ? 'allow' : (JSON.parse(result.stdout) as { hookSpecificOutput: { permissionDecision: 'deny' } }).hookSpecificOutput.permissionDecision
  }

  it('denies every way of reading the installed framework', () => {
    for (const event of [
      read('/app/node_modules/@factoria-js/http/src/multipart.ts'),
      read('/app/node_modules/@factoria-js/http/dist/index.d.ts'),
      read('/app/node_modules/.pnpm/@factoria-js+orm@1.4.0/node_modules/@factoria-js/orm/dist/index.js'),
      read('C:\\app\\node_modules\\@factoria-js\\core\\dist\\index.js'),
      { tool_name: 'Grep', tool_input: { pattern: 'upsert', path: '/app/node_modules/@factoria-js' } },
      { tool_name: 'Glob', tool_input: { pattern: 'node_modules/@factoria-js/**/*.d.ts' } },
      bash('cat node_modules/@factoria-js/orm/src/model.ts'),
      bash('rg -n upsert node_modules/@factoria-js/'),
      bash('find node_modules/@factoria-js -name "*.ts" | xargs grep -l Registry'),
      bash('head -50 "node_modules/@factoria-js/http/README.md"'),
      bash('ls node_modules/@factoria-js'),
      bash(`node -e "console.log(require('fs').readFileSync('node_modules/@factoria-js/orm/src/model.ts','utf8'))"`),
    ]) {
      assert.equal(decide(event), 'deny', JSON.stringify(event))
    }
  })

  it('allows the app, other packages, fct itself and installs, and never blocks on a malformed event', () => {
    for (const event of [
      read('/app/app/services/excel/ingest.ts'),
      read('/app/node_modules/fastify/README.md'),
      read('/app/node_modules/@factoria-jsx/foo/index.js'),
      read('/app/node_modules/@factoria/foo/index.js'),
      read('/app/my_node_modules/@factoria-js/x.ts'),
      bash('npx fct docs "upsert" --package orm'),
      bash('pnpm add @factoria-js/spreadsheet'),
      bash('rm -rf node_modules/@factoria-js/cache && pnpm install'),
      bash('node --test tests/excel.test.ts'),
      { tool_name: 'Grep', tool_input: { pattern: '@factoria-js/orm', path: '/app/app' } },
      'not json',
    ]) {
      assert.equal(decide(event), 'allow', JSON.stringify(event))
    }
  })

  it('speaks each agent\'s documented hook format: Codex, Cursor and Gemini CLI', () => {
    const framework = '/app/node_modules/@factoria-js/orm/src/model.ts'
    // Codex: Claude Code's shape; Bash commands and MCP tools.
    assert.equal((answer(script, 'codex', { tool_name: 'Bash', tool_input: { command: 'cat node_modules/@factoria-js/orm/src/model.ts' } }) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, 'deny')
    assert.equal((answer(script, 'codex', { tool_name: 'mcp__fs__read_file', tool_input: { path: framework } }) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, 'deny')
    assert.deepEqual(answer(script, 'codex', { tool_name: 'Bash', tool_input: { command: 'pnpm test' } }), {})
    // Cursor: beforeReadFile / beforeShellExecution, and an explicit allow.
    assert.equal(answer(script, 'cursor', { file_path: framework, content: '' }).permission, 'deny')
    assert.match(String(answer(script, 'cursor', { command: 'rg upsert node_modules/@factoria-js/', cwd: '/app' }).agent_message), /npx fct docs/)
    assert.deepEqual(answer(script, 'cursor', { file_path: '/app/app/routes.ts', content: '' }), { permission: 'allow' })
    // Gemini CLI: its own tool names and argument keys.
    for (const event of [
      { tool_name: 'read_file', tool_input: { file_path: framework } },
      { tool_name: 'read_many_files', tool_input: { include: ['node_modules/@factoria-js/**/*.ts'] } },
      { tool_name: 'list_directory', tool_input: { dir_path: '/app/node_modules/@factoria-js' } },
      { tool_name: 'grep_search', tool_input: { pattern: 'x', dir_path: 'node_modules/@factoria-js/orm' } },
      { tool_name: 'run_shell_command', tool_input: { command: 'head node_modules/@factoria-js/http/README.md' } },
    ]) {
      assert.equal(answer(script, 'gemini', event).decision, 'deny', JSON.stringify(event))
    }
    assert.deepEqual(answer(script, 'gemini', { tool_name: 'read_file', tool_input: { file_path: '/app/app/routes.ts' } }), { decision: 'allow' })
  })

  it('names the docs command in the denial, logs the miss, and steps aside with FACTORIA_ALLOW_SOURCE=1', () => {
    const result = spawnSync(process.execPath, [script, '--agent', 'claude'], { input: JSON.stringify(read('/app/node_modules/@factoria-js/orm/src/model.ts')), env: { ...process.env, CLAUDE_PROJECT_DIR: project, FACTORIA_ALLOW_SOURCE: '' }, encoding: 'utf8' })
    const reason = (JSON.parse(result.stdout) as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput.permissionDecisionReason
    assert.match(reason, /npx fct docs "<what you want to know>" --package orm/)
    assert.match(readFileSync(join(project, 'storage', 'logs', 'agent-docs-misses.log'), 'utf8'), /@factoria-js\/orm\/src\/model\.ts/)
    assert.equal(decide(read('/app/node_modules/@factoria-js/orm/src/model.ts'), { FACTORIA_ALLOW_SOURCE: '1' }), 'allow')
  })
})

describe('fct agents:install', () => {
  it('writes the kit into an existing project and merges, never replaces, its settings', async () => {
    const app = mkdtempSync(join(tmpdir(), 'fct-agents-'))
    try {
      writeFileSync(join(app, 'package.json'), '{"name":"existing"}\n')
      mkdirSync(join(app, '.claude'))
      writeFileSync(join(app, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', permissions: { deny: ['Read(./.env)'] }, hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [] }] } }))
      writeFileSync(join(app, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }))
      writeFileSync(join(app, 'CLAUDE.md'), '# House rules\n')
      const kernel = createKernel({ cwd: app, stdout: { write: () => true } as never, stderr: { write: () => true } as never })
      assert.equal(await kernel.run(['agents:install']), 0)
      const settings = JSON.parse(readFileSync(join(app, '.claude', 'settings.json'), 'utf8')) as typeof CLAUDE_SETTINGS & { model: string; hooks: { PostToolUse: unknown[] } }
      assert.equal(settings.model, 'opus', 'unrelated settings are kept')
      assert.deepEqual(settings.permissions.deny, ['Read(./.env)', ...CLAUDE_SETTINGS.permissions.deny])
      assert.equal(settings.hooks.PostToolUse.length, 1)
      assert.equal(settings.hooks.PreToolUse.length, 1)
      assert.deepEqual(Object.keys((JSON.parse(readFileSync(join(app, '.mcp.json'), 'utf8')) as { mcpServers: object }).mcpServers), ['other', 'factoria'])
      assert.match(readFileSync(join(app, 'CLAUDE.md'), 'utf8'), /@AGENTS\.md[\s\S]*# House rules/)
      // Idempotent: a second run changes nothing, so it never duplicates the hook or the rules.
      const before = readFileSync(join(app, '.claude', 'settings.json'), 'utf8')
      assert.equal(await kernel.run(['agents:install']), 0)
      assert.equal(readFileSync(join(app, '.claude', 'settings.json'), 'utf8'), before)
    } finally {
      rmSync(app, { recursive: true, force: true })
    }
  })

  it('--agents installs only the agents asked for, and refuses an unknown one', async () => {
    const app = mkdtempSync(join(tmpdir(), 'fct-agents-'))
    try {
      writeFileSync(join(app, 'package.json'), '{"name":"some"}\n')
      const kernel = createKernel({ cwd: app, stdout: { write: () => true } as never, stderr: { write: () => true } as never })
      assert.equal(await kernel.run(['agents:install', '--agents', 'cursor,codex']), 0)
      for (const file of ['.cursor/hooks.json', '.cursor/mcp.json', '.codex/hooks.json', '.codex/config.toml', '.agents/factoria-docs-guard.mjs', 'AGENTS.md', '.mcp.json']) assert.ok(existsSync(join(app, file)), file)
      for (const file of ['.claude/settings.json', '.gemini/settings.json']) assert.ok(!existsSync(join(app, file)), `${file} is not written`)
      // The TOML section is added once.
      assert.equal(await kernel.run(['agents:install', '--agents', 'codex']), 0)
      assert.equal(readFileSync(join(app, '.codex/config.toml'), 'utf8').match(/\[mcp_servers\.factoria\]/g)?.length, 1)
      assert.equal(await kernel.run(['agents:install', '--agents', 'copilot']), 1)
    } finally {
      rmSync(app, { recursive: true, force: true })
    }
  })

  it('mergeSettings unions rule lists, replaces values the kit owns, and keeps everything else', () => {
    assert.deepEqual(
      mergeSettings({ model: 'opus', permissions: { deny: ['Read(./.env)'] }, nested: { keep: true } }, { permissions: { deny: ['Read(./node_modules/@factoria-js/**)'] }, nested: { add: 1 } }),
      { model: 'opus', permissions: { deny: ['Read(./.env)', 'Read(./node_modules/@factoria-js/**)'] }, nested: { keep: true, add: 1 } },
    )
    // A command's args are one value: an older ["fct","mcp"] is replaced, never united into ["fct","mcp","docs:mcp"].
    assert.deepEqual(mergeSettings({ mcpServers: { factoria: { command: 'npx', args: ['fct', 'mcp'] }, other: { command: 'x' } } }, MCP_JSON), {
      mcpServers: { factoria: { command: 'npx', args: ['fct', 'docs:mcp'] }, other: { command: 'x' } },
    })
    // A changed guard hook entry replaces the old one instead of running the guard twice.
    const old = { hooks: { PreToolUse: [{ matcher: 'Read|Grep', hooks: [{ type: 'command', command: 'node .claude/hooks/factoria-docs-guard.mjs' }] }, { matcher: 'Edit', hooks: [] }] } }
    const merged = mergeSettings(old, CLAUDE_SETTINGS) as { hooks: { PreToolUse: { matcher: string }[] } }
    assert.deepEqual(merged.hooks.PreToolUse.map((entry) => entry.matcher), ['Edit', CLAUDE_SETTINGS.hooks.PreToolUse[0].matcher])
  })
})
