import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from '@factoria-js/support/fs'
import { dirname, join } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import {
  CLAUDE_SETTINGS,
  CODEX_HOOKS,
  CODEX_MCP_TOML,
  CURSOR_HOOKS,
  CURSOR_MCP,
  GEMINI_SETTINGS,
  GUARD_PATH,
  GUARD_SCRIPT,
  MCP_JSON,
  agentsMarkdown,
  mergeSettings,
} from '../agents/kit.ts'
import { defineCommand } from '../command.ts'
import { FACTORIA_DOCS_URL } from './new.ts'

const POINTER = 'Read AGENTS.md first: it says where to look up the Factoria framework (docs before code).'
export const AGENTS = ['claude', 'cursor', 'codex', 'gemini'] as const
export type AgentName = (typeof AGENTS)[number]

/** The files one install writes, in order. `json` files are merged into what exists; `text` files are kept when they differ. */
export function agentFiles(agents: readonly AgentName[]): { readonly file: string; readonly json?: unknown; readonly text?: string; readonly append?: string }[] {
  const files: { file: string; json?: unknown; text?: string; append?: string }[] = [
    { file: 'AGENTS.md', text: agentsMarkdown(FACTORIA_DOCS_URL) },
    { file: GUARD_PATH, text: GUARD_SCRIPT },
    { file: '.mcp.json', json: MCP_JSON },
  ]
  if (agents.includes('claude')) files.push({ file: '.claude/settings.json', json: CLAUDE_SETTINGS })
  if (agents.includes('cursor')) files.push({ file: '.cursor/hooks.json', json: CURSOR_HOOKS }, { file: '.cursor/mcp.json', json: CURSOR_MCP })
  if (agents.includes('codex')) files.push({ file: '.codex/hooks.json', json: CODEX_HOOKS }, { file: '.codex/config.toml', append: CODEX_MCP_TOML })
  if (agents.includes('gemini')) files.push({ file: '.gemini/settings.json', json: GEMINI_SETTINGS })
  return files
}

/**
 * `fct agents:install`: makes coding agents use the framework docs instead of reading `node_modules/@factoria-js`,
 * in an existing project (`fct new` writes the same files for every agent). JSON settings are merged, never
 * replaced; a changed `AGENTS.md` or guard script is kept unless `--force`; a second run changes nothing.
 */
export const agentsInstallCommand = defineCommand('agents:install', {
  description: 'Make AI coding agents use the framework docs (fct docs, MCP) instead of reading node_modules/@factoria-js',
  flags: {
    agents: { type: 'string', description: `Comma-separated: ${AGENTS.join(', ')} (default: all)` },
    force: { type: 'boolean', description: 'Overwrite AGENTS.md and the guard script when they differ' },
  },
  run({ cwd, flags, output }) {
    if (!existsSync(join(cwd, 'package.json'))) throw new FactoriaError('FCT_E062', 'Run fct agents:install in a project root (no package.json here).')
    const requested = typeof flags.agents === 'string' ? flags.agents.split(',').map((name) => name.trim().toLowerCase()).filter(Boolean) : [...AGENTS]
    const unknown = requested.filter((name) => !(AGENTS as readonly string[]).includes(name))
    if (unknown.length > 0) throw new FactoriaError('FCT_E061', `Unknown agent: ${unknown.join(', ')}. Use any of ${AGENTS.join(', ')}.`)
    const agents = requested as AgentName[]

    const written: { file: string; action: string }[] = []
    const record = (file: string, action: string): void => {
      written.push({ file, action })
    }
    const put = (file: string, content: string, keepChanged: boolean): void => {
      const path = join(cwd, file)
      const exists = existsSync(path)
      if (exists && readFileSync(path, 'utf8') === content) return record(file, 'unchanged')
      if (exists && keepChanged && flags.force !== true) return record(file, 'kept (differs; --force replaces it)')
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
      record(file, exists ? 'updated' : 'created')
    }

    for (const entry of agentFiles(agents)) {
      const path = join(cwd, entry.file)
      if (entry.json !== undefined) {
        let base: unknown = {}
        if (existsSync(path)) {
          try {
            base = JSON.parse(readFileSync(path, 'utf8'))
          } catch {
            throw new FactoriaError('FCT_E061', `${entry.file} is not valid JSON; fix it, then run fct agents:install again.`)
          }
        }
        put(entry.file, `${JSON.stringify(mergeSettings(base, entry.json), null, 2)}\n`, false)
      } else if (entry.append !== undefined) {
        const current = existsSync(path) ? readFileSync(path, 'utf8') : ''
        // TOML is not merged: the section is added once, and an existing one (even edited) is left alone.
        if (/^\[mcp_servers\.factoria\]/m.test(current)) record(entry.file, 'unchanged')
        else put(entry.file, `${current}${current === '' || current.endsWith('\n') ? '' : '\n'}${entry.append.trimStart()}`, false)
      } else {
        put(entry.file, entry.text!, true)
      }
    }
    try {
      chmodSync(join(cwd, GUARD_PATH), 0o755)
    } catch {
      // Windows: every hook runs the guard through `node`, so the mode does not matter.
    }
    for (const pointer of ['CLAUDE.md', 'GEMINI.md']) {
      const path = join(cwd, pointer)
      const line = pointer === 'CLAUDE.md' ? `${POINTER}\n\n@AGENTS.md\n` : `${POINTER}\n`
      if (!existsSync(path)) put(pointer, line, true)
      else if (!readFileSync(path, 'utf8').includes('AGENTS.md')) put(pointer, `${line}\n${readFileSync(path, 'utf8')}`, false)
      else record(pointer, 'unchanged')
    }

    output.result({ agents, files: written })
    for (const item of written) output.line(`${item.action.padEnd(9)} ${item.file}`)
    output.line()
    output.success(`Docs first for ${agents.join(', ')}: reads of node_modules/@factoria-js are refused and point to \`npx fct docs\`.`)
    output.line('Commit these files so every agent session in this repository gets them.')
    if (agents.includes('codex')) output.line('Codex: open /hooks once and trust the Factoria docs guard; Codex skips a project hook until it is trusted.')
    if (agents.includes('claude')) output.line('Claude Code: accept the workspace trust dialog once; project hooks do not run before it.')
    return 0
  },
})
