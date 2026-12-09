import { existsSync, mkdirSync, readFileSync, writeFileSync } from '@factoria-js/support/fs'
import { dirname, resolve } from 'node:path'
import { FactoriaError, definePlugin } from '@factoria-js/core'
import type { AppContext } from '@factoria-js/core'
import type { Router } from '@factoria-js/http'
import { generateClient } from './client.ts'
import type { OpenApiDocument, OpenApiPluginOptions, OpenApiVersion } from './contracts.ts'
import { breakingAllowed, diffOpenApi } from './diff.ts'
import { buildOpenApi } from './document.ts'
import { renderOpenApiHtml } from './html.ts'

interface CommandContextLike {
  readonly args: Readonly<Record<string, string | string[] | undefined>>
  readonly flags: Readonly<Record<string, unknown>>
  readonly cwd?: string
  readonly output: { line(text?: string): void; success(text: string): void; warn(text: string): void; error(text: string): void; result(data: unknown): void }
  app(): Promise<AppContext>
}

function writeOutputFile(cwd: string, file: string, text: string): void {
  const target = resolve(cwd, file)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text)
}

const openapiPlugin = definePlugin<OpenApiPluginOptions>({
  name: '@factoria-js/openapi',
  requires: { plugins: ['@factoria-js/http'] },
  boot({ app, config, extend, container }) {
    const path = config.path ?? '/docs'
    const document = (openapiVersion = config.openapiVersion): OpenApiDocument =>
      buildOpenApi(container.make('http.router' as never) as Router, { ...config, openapiVersion })
    // /docs is a development tool: off outside `local` unless explicitly turned on.
    if (app.env === 'local' || config.serveInProduction === true) {
      extend.router((router) => {
        router.get(path, () => {
          const rendered = renderOpenApiHtml(document(), { title: config.title })
          return new Response(rendered.html, {
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'content-security-policy': rendered.csp,
            },
          })
        })
        router.get(`${path}/openapi.json`, () => Response.json(document()))
      })
    }

    const generateOpenApi = {
      kind: 'command' as const,
      name: 'generate:openapi',
      description: 'Write the OpenAPI 3.1 document of the routes',
      definition: {
        description: 'Write the OpenAPI document of the routes (3.1.0 by default, or 3.2.0)',
        flags: {
          out: { type: 'string', description: 'Output file (default openapi.json)' },
          'openapi-version': { type: 'string', description: 'OpenAPI version of the document: 3.1.0 (default) or 3.2.0' },
          html: { type: 'string', description: 'Also write a self-contained HTML reference to this path' },
          check: {
            type: 'boolean',
            description: 'Check that committed output files match the generated output without writing',
            default: false,
          },
        },
        async run(context: CommandContextLike) {
          await context.app()
          const cwd = context.cwd ?? '.'
          const out = typeof context.flags.out === 'string' ? context.flags.out : 'openapi.json'
          const htmlPath = typeof context.flags.html === 'string' && context.flags.html !== '' ? context.flags.html : undefined
          const check = context.flags.check === true
          const requested = context.flags['openapi-version']
          if (requested !== undefined && requested !== '3.1.0' && requested !== '3.2.0') {
            context.output.error(`--openapi-version must be 3.1.0 or 3.2.0, got ${String(requested)}.`)
            return 1
          }
          const doc = document(requested as OpenApiVersion | undefined)
          const jsonText = `${JSON.stringify(doc, null, 2)}\n`
          const rendered = htmlPath === undefined ? undefined : renderOpenApiHtml(doc, { title: config.title })

          if (check) {
            const targets: readonly [string, string][] =
              rendered === undefined || htmlPath === undefined
                ? [[out, jsonText]]
                : [
                    [out, jsonText],
                    [htmlPath, rendered.html],
                  ]
            const stale: Array<{ readonly file: string; readonly reason: 'missing' | 'differs' }> = []
            for (const [file, expected] of targets) {
              const target = resolve(cwd, file)
              if (!existsSync(target)) stale.push({ file, reason: 'missing' })
              else if (readFileSync(target, 'utf8') !== expected) stale.push({ file, reason: 'differs' })
            }
            if (stale.length > 0) {
              for (const entry of stale) {
                context.output.error(
                  `${entry.file}: ${entry.reason === 'missing' ? 'does not exist' : 'differs from generated OpenAPI output'}.`,
                )
              }
              context.output.result({ ok: false, stale })
              return 1
            }
            const checked = targets.map(([file]) => file)
            context.output.success(`Up to date: ${checked.join(', ')}`)
            context.output.result({ ok: true, checked })
            return 0
          }

          writeOutputFile(cwd, out, jsonText)
          if (rendered !== undefined && htmlPath !== undefined) {
            writeOutputFile(cwd, htmlPath, rendered.html)
            context.output.success(`Wrote ${out} and ${htmlPath}`)
            context.output.result({
              written: out,
              html: htmlPath,
              styleHashes: rendered.styleHashes,
              scriptHashes: rendered.scriptHashes,
              csp: rendered.csp,
            })
          } else {
            context.output.success(`Wrote ${out}`)
            context.output.result({ written: out })
          }
          return 0
        },
      },
    }
    const generateClientCommand = {
      kind: 'command' as const,
      name: 'generate:client',
      description: 'Write a typed fetch client with precomputed types',
      definition: {
        description: 'Write the typed fetch client with precomputed types',
        flags: { out: { type: 'string', description: 'Output file (default client.ts)' } },
        async run(context: CommandContextLike) {
          await context.app()
          const cwd = context.cwd ?? '.'
          const out = typeof context.flags.out === 'string' ? context.flags.out : 'client.ts'
          writeOutputFile(cwd, out, generateClient(document()))
          context.output.success(`Wrote ${out}`)
          context.output.result({ written: out })
          return 0
        },
      },
    }
    const diffCommand = {
      kind: 'command' as const,
      name: 'openapi:diff',
      description: 'Fail when the API breaks clients without a major version bump',
      definition: {
        description: 'Fail when the API breaks clients without a major version bump',
        flags: {
          base: { type: 'string', description: 'The released document (JSON)' },
          head: { type: 'string', description: 'The new document (JSON); default: build it from the routes' },
        },
        async run(context: CommandContextLike) {
          const cwd = context.cwd ?? '.'
          if (typeof context.flags.base !== 'string') {
            context.output.error('Pass --base <released openapi.json>.')
            return 1
          }
          const base = JSON.parse(readFileSync(resolve(cwd, context.flags.base), 'utf8')) as OpenApiDocument
          let head: OpenApiDocument
          if (typeof context.flags.head === 'string') head = JSON.parse(readFileSync(resolve(cwd, context.flags.head), 'utf8')) as OpenApiDocument
          else {
            await context.app()
            head = document()
          }
          const changes = diffOpenApi(base, head)
          const breaking = changes.filter((change) => change.breaking)
          for (const change of changes) context.output.line(`${change.breaking ? 'BREAKING' : 'change  '} ${change.rule}: ${change.where} — ${change.message}`)
          const allowed = breakingAllowed(base.info.version, head.info.version)
          context.output.result({ base: base.info.version, head: head.info.version, changes, breaking: breaking.length, allowed })
          if (breaking.length > 0 && !allowed) {
            const error = new FactoriaError('FCT_E117', `${breaking.length} breaking change(s) from ${base.info.version} to ${head.info.version} need a major version bump.`)
            context.output.error(error.message)
            return 1
          }
          context.output.success(breaking.length === 0 ? 'No breaking changes.' : `${breaking.length} breaking change(s), allowed by the major version bump.`)
          return 0
        },
      },
    }
    extend.command(generateOpenApi)
    extend.command(generateClientCommand)
    extend.command(diffCommand)
  },
})

/** The `@factoria-js/openapi` plugin: `/docs` in development and the `generate:*` / `openapi:diff` commands. */
export function openapi(options: OpenApiPluginOptions) {
  return openapiPlugin(options)
}
