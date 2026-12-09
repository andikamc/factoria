import { mkdirSync, writeFileSync } from '@factoria-js/support/fs'
import { dirname, relative, resolve } from 'node:path'
import { ERROR_CODES, FactoriaError } from '@factoria-js/core'
import { defineCommand } from '../command.ts'
import type { Command } from '../contracts.ts'
import { buildDocsIndex } from '../docs/index.ts'
import { buildLlmsTxt } from '../docs/llms.ts'
import { serveDocsMcp } from '../docs/mcp.ts'
import type { DocEntry, DocKind } from '../docs/index.ts'

/**
 * `fct docs`: the framework documentation for the version installed in this project, searchable from a
 * terminal or an agent. It reads the installed packages, so it never describes a different version.
 *
 *   fct docs "upsert on conflict"              ranked sections, exports and errors
 *   fct docs --read @factoria-js/orm#4-race-safe…  one section or export, whole
 *   fct docs --api createConnectionRegistry    one export's signature and doc comment
 */
const KINDS: readonly DocKind[] = ['guide', 'api', 'error', 'command']

/** Commands are injected by the kernel (it owns the list), so a plugin's commands are searchable too. */
let commandSource: () => readonly Command[] = () => []
export function setDocsCommandSource(source: () => readonly Command[]): void {
  commandSource = source
}

const excerpt = (text: string, size = 280): string => {
  const flat = text.replace(/```[\s\S]*?```/g, (block) => block.split('\n').slice(0, 4).join(' ')).replace(/\s+/g, ' ').trim()
  return flat.length <= size ? flat : `${flat.slice(0, size)}…`
}

/** `fct docs:mcp`: the docs tools as an MCP server on stdio, with no app boot. `.mcp.json` registers it. */
export const docsMcpCommand = defineCommand('docs:mcp', {
  description: 'Serve the framework docs to AI coding agents over MCP on stdio (docs_search, docs_read, api_lookup, explain_error)',
  async run({ cwd }) {
    await serveDocsMcp({ root: cwd })
    return 0
  },
})

const render = (entry: DocEntry): string => `${entry.title}  (${entry.package} ${entry.version}, ${entry.kind})\nid: ${entry.id}\nsource: ${entry.source}\n\n${entry.text}`

export const docsCommand = defineCommand('docs', {
  description: 'Search the framework docs for the installed version: guides, exported APIs, error codes and commands',
  args: [{ name: 'query', description: 'What to look for, in words or a symbol name', required: false, variadic: true }],
  flags: {
    read: { type: 'string', description: 'Print one entry in full, by the id a search shows' },
    api: { type: 'string', description: 'Print the signature and doc comment of an exported symbol' },
    package: { type: 'string', description: 'Only this package (e.g. orm or @factoria-js/orm)' },
    kind: { type: 'string', description: 'Only guide, api, error or command' },
    limit: { type: 'number', description: 'Most results (default 8)' },
    llms: { type: 'boolean', description: 'Write llms.txt (https://llmstxt.org): the guides and installed packages as links' },
    full: { type: 'boolean', description: 'With --llms, write llms-full.txt instead: the full text of the guides, READMEs and error codes' },
    output: { type: 'string', description: 'With --llms, the file to write (default llms.txt, or llms-full.txt with --full)' },
  },
  run({ args, flags, output, cwd }) {
    const index = buildDocsIndex({ root: cwd, errors: ERROR_CODES, commands: commandSource().filter((command) => command.definition.hidden !== true).map((command) => ({ name: command.name, description: command.definition.description, ...(command.definition.flags === undefined ? {} : { flags: command.definition.flags }) })) })
    if (index.packages.length === 0) {
      throw new FactoriaError('FCT_E062', 'No @factoria-js/* package is installed here: run it inside a Factoria project after installing dependencies.')
    }

    if (flags.llms === true) {
      const target = resolve(cwd, typeof flags.output === 'string' ? flags.output : flags.full === true ? 'llms-full.txt' : 'llms.txt')
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, buildLlmsTxt({ root: cwd, outputDir: dirname(target), index, errors: ERROR_CODES, full: flags.full === true }), 'utf8')
      output.success(`Wrote ${relative(cwd, target) || target}`)
      return 0
    }

    if (typeof flags.read === 'string') {
      const entry = index.get(flags.read)
      if (entry === undefined) throw new FactoriaError('FCT_E061', `No docs entry "${flags.read}". Search first: fct docs <words>.`)
      if (output.json) output.result(entry)
      else output.line(render(entry))
      return 0
    }

    if (typeof flags.api === 'string') {
      const found = index.lookup(flags.api, typeof flags.package === 'string' ? flags.package : undefined)
      if (found.length === 0) {
        const near = index.search(flags.api, { kind: 'api', limit: 5 }).map((hit) => hit.entry.title)
        throw new FactoriaError('FCT_E061', `No export named "${flags.api}".${near.length === 0 ? '' : ` Closest: ${near.join(', ')}.`}`)
      }
      if (output.json) output.result(found)
      else output.line(found.map(render).join('\n\n────────\n\n'))
      return 0
    }

    const query = [args.query].flat().filter((part): part is string => typeof part === 'string').join(' ').trim()
    if (query === '') {
      const summary = { packages: index.packages, entries: index.entries.length }
      if (output.json) output.result(summary)
      else {
        output.line(`${index.entries.length} docs entries for ${index.packages.length} installed packages.`)
        output.line('Search: fct docs <words>   Read: fct docs --read <id>   Export: fct docs --api <Name>')
      }
      return 0
    }
    const kind = typeof flags.kind === 'string' ? flags.kind : undefined
    if (kind !== undefined && !KINDS.includes(kind as DocKind)) throw new FactoriaError('FCT_E061', `--kind must be one of ${KINDS.join(', ')}.`)
    const limit = Number(flags.limit ?? 8)
    const hits = index.search(query, {
      ...(typeof flags.package === 'string' ? { package: flags.package } : {}),
      ...(kind === undefined ? {} : { kind: kind as DocKind }),
      limit: Number.isFinite(limit) && limit > 0 ? limit : 8,
    })
    if (output.json) {
      output.result({ query, results: hits.map((hit) => ({ id: hit.entry.id, kind: hit.entry.kind, package: hit.entry.package, version: hit.entry.version, title: hit.entry.title, score: Number(hit.score.toFixed(2)), excerpt: excerpt(hit.entry.text) })) })
      return 0
    }
    if (hits.length === 0) {
      output.warn(`Nothing in the docs matches "${query}". Try other words, or fct docs --api <Name> for an export.`)
      return 1
    }
    for (const hit of hits) {
      output.line(`${hit.entry.title}  [${hit.entry.kind}, ${hit.entry.package}]`)
      output.line(`  ${excerpt(hit.entry.text, 200)}`)
      output.line(`  → fct docs --read ${JSON.stringify(hit.entry.id)}`)
      output.line()
    }
    return 0
  },
})
