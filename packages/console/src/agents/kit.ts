/**
 * The agent kit: the files that make a coding agent look the framework up in its docs instead of
 * reading `node_modules/@factoria-js/*`. Instructions alone do not do it (agents read the code anyway), so
 * the kit also enforces it where the agent allows:
 *
 * - Claude Code: a `PreToolUse` hook (`.claude/hooks/factoria-docs-guard.mjs`) denies `Read`, `Grep`,
 *   `Glob` and shell reads (`cat`, `grep`, `rg`, `sed`, `head`, `find`, …) of `@factoria-js` package files,
 *   and the denial tells the agent the exact `fct docs` command to run instead. Settings also deny
 *   `Read` on those paths, so the rule holds even if the hook script is removed.
 * - Every MCP client: `.mcp.json` registers `fct docs:mcp`, whose `docs_search`, `docs_read`, `api_lookup`
 *   and `explain_error` tools answer from the installed version.
 * - Every agent: `AGENTS.md` (also `CLAUDE.md`, `GEMINI.md`) says docs first, and why.
 *
 * Escape hatch, for the rare question the docs cannot answer: `FACTORIA_ALLOW_SOURCE=1` in the agent's
 * environment turns the guard off. A denial is logged to `storage/logs/agent-docs-misses.log`, which is
 * the list of what the docs should cover next.
 */

import { readFileSync } from '@factoria-js/support/fs'

/** One copy in the project; every agent's hook config runs it with its own `--agent`. */
export const GUARD_PATH = '.agents/factoria-docs-guard.mjs'

/**
 * The hook script, shipped as `agents/guard.mjs` in this package and copied into the project. Plain `.mjs` with no
 * imports beyond Node, so it runs before dependencies are installed and does not depend on the framework version it
 * guards. It is a real file (not a string here) so it is linted, tested and readable as it will run.
 */
export const GUARD_SCRIPT: string = readFileSync(new URL('../../agents/guard.mjs', import.meta.url), 'utf8')

/** Hook registration and a deny rule that still holds without the hook, merged into `.claude/settings.json`. */
export const CLAUDE_SETTINGS = {
  hooks: {
    PreToolUse: [
      {
        matcher: 'Read|Grep|Glob|Bash|PowerShell|Monitor',
        hooks: [{ type: 'command', command: `node "\${CLAUDE_PROJECT_DIR}/${GUARD_PATH}" --agent claude`, timeout: 10 }],
      },
    ],
  },
  permissions: {
    deny: ['Read(./node_modules/@factoria-js/**)', 'Read(./node_modules/.pnpm/@factoria-js+*/**)'],
    allow: ['Bash(npx fct docs:*)', 'Bash(npx fct explain:*)', 'mcp__factoria__docs_search', 'mcp__factoria__docs_read', 'mcp__factoria__api_lookup', 'mcp__factoria__explain_error'],
  },
} as const

/**
 * Cursor: `.cursor/hooks.json`. `beforeReadFile` and `beforeShellExecution` can deny; project hooks run from the
 * project root, so the path is relative.
 */
export const CURSOR_HOOKS = {
  version: 1,
  hooks: {
    beforeReadFile: [{ command: `node ${GUARD_PATH} --agent cursor` }],
    beforeShellExecution: [{ command: `node ${GUARD_PATH} --agent cursor` }],
  },
} as const

/** Cursor reads MCP servers from `.cursor/mcp.json`, not `.mcp.json`. */
export const CURSOR_MCP = { mcpServers: { factoria: { command: 'npx', args: ['fct', 'docs:mcp'] } } } as const

/**
 * Codex: `.codex/hooks.json`. Codex shell commands arrive as `Bash`; MCP tools by their name. `timeout` is in
 * seconds. Codex runs a project hook only after the user reviews and trusts it (again whenever it changes).
 */
export const CODEX_HOOKS = {
  hooks: {
    PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `node ${GUARD_PATH} --agent codex`, timeout: 10, statusMessage: 'Factoria docs guard' }] }],
  },
} as const

/** Codex reads MCP servers from `.codex/config.toml`; appended when the section is missing (TOML is not merged). */
export const CODEX_MCP_TOML = `
# Factoria framework docs for the installed version (fct agents:install).
[mcp_servers.factoria]
command = "npx"
args = ["fct", "docs:mcp"]
`

/**
 * Gemini CLI: `.gemini/settings.json`. `BeforeTool` matches tool names by regex; `timeout` is in milliseconds.
 * `contextFileName` makes it read `AGENTS.md` as well as `GEMINI.md`.
 */
export const GEMINI_SETTINGS = {
  contextFileName: ['GEMINI.md', 'AGENTS.md'],
  hooks: {
    BeforeTool: [
      {
        matcher: 'read_file|read_many_files|list_directory|glob|grep_search|search_file_content|run_shell_command',
        hooks: [{ type: 'command', name: 'factoria-docs-guard', command: `node ${GUARD_PATH} --agent gemini`, timeout: 10000 }],
      },
    ],
  },
  mcpServers: { factoria: { command: 'npx', args: ['fct', 'docs:mcp'] } },
} as const

/**
 * The docs server for every MCP client that reads a project `.mcp.json` (Claude Code, Cursor, and others).
 * `fct docs:mcp` boots nothing, so it works without `.env` or a database; `fct mcp` adds the app's own tools.
 */
export const MCP_JSON = { mcpServers: { factoria: { command: 'npx', args: ['fct', 'docs:mcp'] } } } as const

/**
 * Lists that are sets of independent rules, merged as a union so the user's own entries stay. Any other
 * array is one value (a command's `args`) and is replaced: `["fct","mcp"]` united with `["fct","docs:mcp"]`
 * would be a broken command.
 */
const UNION_KEYS = new Set(['allow', 'deny', 'ask', 'PreToolUse', 'PostToolUse', 'BeforeTool', 'beforeReadFile', 'beforeShellExecution', 'contextFileName'])

/**
 * Merges `addition` into `base`, object key by key. Rule lists (`UNION_KEYS`) become a union; a hook entry
 * from this kit replaces its older form (same `matcher`, same guard command) instead of being added twice.
 * Under `mcpServers.factoria`, and for every other value this kit owns, the kit's value wins; the user's
 * other keys and servers are kept.
 */
export function mergeSettings(base: unknown, addition: unknown, key?: string): unknown {
  if (Array.isArray(addition)) {
    if (!Array.isArray(base) || key === undefined || !UNION_KEYS.has(key)) return addition
    const ours = (item: unknown): boolean => JSON.stringify(item).includes(GUARD_PATH.split('/').at(-1)!)
    const kept = base.filter((item) => !(ours(item) && addition.some(ours)))
    const seen = new Set(kept.map((item) => JSON.stringify(item)))
    return [...kept, ...addition.filter((item) => !seen.has(JSON.stringify(item)))]
  }
  if (base !== null && typeof base === 'object' && addition !== null && typeof addition === 'object' && !Array.isArray(base)) {
    const result: Record<string, unknown> = { ...(base as Record<string, unknown>) }
    for (const [name, value] of Object.entries(addition)) result[name] = name in result ? mergeSettings(result[name], value, name) : value
    return result
  }
  return addition
}

/** `AGENTS.md`: docs first, with the commands that answer from the installed version. */
export function agentsMarkdown(docsUrl: string): string {
  return `# Working on this app (for AI coding agents)

This is a Factoria app: a TypeScript backend framework that runs \`.ts\` directly on Node.js 26. The framework is the
\`@factoria-js/*\` packages in \`node_modules\`. Your own code is \`app/\`, \`config/\`, \`database/\`, \`resources/\`,
\`tests/\` and \`factoria.config.ts\`.

## Look the framework up in its docs, not its code

Do not read, grep or list files under \`node_modules/@factoria-js/\`. Ask the docs, which are built from the installed
packages and so describe exactly the version this app runs:

| You want | Run | MCP tool (\`fct mcp\`) |
|---|---|---|
| How to do something | \`npx fct docs "<words>"\` (add \`--package orm\` to narrow) | \`docs_search\` |
| One section or export in full | \`npx fct docs --read "<id>"\` (ids come from a search) | \`docs_read\` |
| A function's or type's signature and doc comment | \`npx fct docs --api createConnectionRegistry\` | \`api_lookup\` |
| What an \`FCT_E…\` error means and how to fix it | \`npx fct explain FCT_E070\` | \`explain_error\` |

Add \`--json\` to any \`fct\` command for machine-readable output.

In Claude Code this is enforced: reads of \`node_modules/@factoria-js/\` are blocked and the block message names the docs
command to run instead. If the docs truly do not answer a question, say which question in your reply, so the docs can
be extended; the user can then allow source reads for a session with \`FACTORIA_ALLOW_SOURCE=1\`.

## Then the app itself

The CLI reads this project, so it is always current:

- \`npx fct route:list --json\`, \`npx fct config:show <path> --json\`, \`npx fct plugin:list\`, \`npx fct about\`.
- \`npx fct check\`: system checks, \`--deploy\` for production readiness.
- \`npx fct docs:mcp\` (registered in \`.mcp.json\`) serves the docs tools above; with \`@factoria-js/mcp\` installed,
  \`npx fct mcp\` serves them too, plus \`app_info\`, \`list_routes\`, \`database_schema\`, \`config\` and \`last_error\`.

## Conventions this app follows

- **Migrations change the schema, seeders write rows.** \`database/migrations\` creates and alters tables only. Rows the
  app needs (roles, permissions, settings, lookup values) go in \`database/seeders\` as a rerunnable \`defineSeeder()\`
  (\`firstOrCreate\` / \`updateOrCreate\`), run with \`npx fct db:seed\`. Never insert data from a migration.
- **New tables come from models.** Change \`app/models\`, then \`npx fct make:migration <name> --diff\` writes the migration.
- **Look before writing.** \`npx fct docs "<what you are about to build>"\` first: the framework usually has it.

The docs site has the same content for people: ${docsUrl}
`
}
