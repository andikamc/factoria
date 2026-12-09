import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'
import { createApp } from '@factoria-js/core'
import { createHttpServer, createRouter, describeRoutes, http } from '@factoria-js/http'
import type { Router } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { schema } from '@factoria-js/validator'
import { breakingAllowed, buildOpenApi, diffOpenApi, generateClient, openapi, renderOpenApiHtml } from '../src/index.ts'
import type { OpenApiDocument, RouteDocs } from '../src/index.ts'

const run = promisify(execFile)
const root = resolve(import.meta.dirname, '../../..')

const User = schema.object({ id: schema.number().int(), name: schema.string(), email: schema.string().email() })

function routes(router: Router, withEmail = true): void {
  const Response = withEmail ? User : User.omit('email')
  router.get('/users/:id', { name: 'users.show', params: schema.object({ id: schema.coerceNumber().int() }), response: Response }, ({ params }) => ({ id: params.id, name: 'ann', email: 'ann@example.test' }))
  router.post('/users', { name: 'users.store', body: schema.object({ name: schema.string().min(2), email: schema.string().email() }), response: Response }, ({ body, response }) => response.created({ id: 7, ...body }))
  router.get('/users', { name: 'users.index', query: schema.object({ page: schema.coerceNumber().int().optional() }) }, ({ query }) => ({ page: query.page ?? 1 }))
}

function document(withEmail = true, version = '1.0.0'): OpenApiDocument {
  const router = createRouter()
  routes(router, withEmail)
  return buildOpenApi(router, { title: 'Users', version })
}

function docAppConfig(env: string) {
  return { environment: env, plugins: [http(), openapi({ title: 'Users', version: '1.0.0' })], routes: (router: Router) => routes(router) }
}

describe('OpenAPI', () => {
  it('builds paths, parameters, bodies and responses from route schemas', () => {
    const doc = document()
    assert.equal(doc.openapi, '3.1.0')
    const show = doc.paths['/users/{id}']!.get!
    assert.equal(show.operationId, 'usersShow')
    assert.deepEqual(show.parameters, [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }])
    assert.deepEqual((show.responses['200']!.content!['application/json']!.schema as { required: string[] }).required, ['id', 'name', 'email'])
    const store = doc.paths['/users']!.post!
    assert.equal(store.requestBody?.required, true)
    assert.ok(store.responses['201'] && store.responses['422'], '201 for POST and 422 for validation')
    assert.deepEqual(doc.paths['/users']!.get!.parameters, [{ name: 'page', in: 'query', required: false, schema: { type: 'integer' } }])
  })

  it('serves /docs in local only', async () => {
    await using local = await createTestApp(docAppConfig('local') as never)
    ;(await local.http.get('/docs')).assertStatus(200)
    assert.equal((await local.http.get('/docs/openapi.json')).json<OpenApiDocument>().info.title, 'Users')
    await using production = await createTestApp(docAppConfig('production') as never)
    ;(await production.http.get('/docs')).assertStatus(404)
  })

  it('acceptance: the generated client compiles and calls a sample route', async () => {
    const dir = mkdtempSync(join(root, '.openapi-client-'))
    const app = createApp({ name: 'client', environment: 'test', debug: false, processEnv: {}, plugins: [http()] })
    await app.run()
    routes(app.container.make('http.router'))
    const server = await createHttpServer(app, { host: '127.0.0.1', port: 0 })
    try {
      const address = await server.listen()
      writeFileSync(join(dir, 'client.ts'), generateClient(document()))
      writeFileSync(
        join(dir, 'use.ts'),
        `import { createClient } from './client.ts'
const api = createClient({ baseUrl: process.argv[2]! })
const user = await api.usersShow({ id: 1 })
const email: string = user.email
const created = await api.usersStore({ name: 'bob', email: 'bob@example.test' })
// @ts-expect-error a wrong body field is a compile error
void (() => api.usersStore({ nam: 'x', email: 'y' }))
console.log(JSON.stringify({ email, created: created.id }))
`,
      )
      writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ extends: '../tsconfig.base.json', compilerOptions: { noEmit: true }, include: ['*.ts'] }))
      await run(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(dir, 'tsconfig.json')], { cwd: root })
      const { stdout } = await run(process.execPath, ['--no-warnings', join(dir, 'use.ts'), `http://127.0.0.1:${address.port}`])
      assert.deepEqual(JSON.parse(stdout.trim()), { email: 'ann@example.test', created: 7 })
    } finally {
      await server.close(500)
      await app.shutdown('done')
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('OpenAPI 3.2 output', () => {
  const Tick = schema.object({ at: schema.string() })

  function richRouter(): Router {
    const router = createRouter()
    router.get('/feed', { name: 'feed.events', response: Tick, meta: { docs: { tags: ['Feed'], responses: { 200: { description: 'Event stream', summary: 'Live events', contentType: 'text/event-stream', schema: Tick } } } } }, () => ({ at: '' }))
    router.get('/users', { name: 'users.index', meta: { docs: { responses: { 200: { description: 'Users', summary: 'All users', schema: User } } } } }, () => [])
    return router
  }

  const configured = {
    title: 'Feed',
    version: '2.0.0',
    servers: [{ name: 'prod', url: 'https://api.example.test', description: 'Production' }],
    tags: [
      { name: 'external', summary: 'External', kind: 'audience' },
      { name: 'partner', summary: 'Partner', parent: 'external', kind: 'audience' },
    ],
    securitySchemes: {
      oauth: {
        type: 'oauth2' as const,
        oauth2MetadataUrl: 'https://auth.example.test/.well-known/oauth-authorization-server',
        deprecated: true,
        flows: {
          deviceAuthorization: { deviceAuthorizationUrl: 'https://auth.example.test/device', tokenUrl: 'https://auth.example.test/token', scopes: { read: 'Read' } },
        },
      },
    },
    self: 'https://example.test/openapi.json',
  }

  it('emits $self, server names, tag hierarchy, response summaries, itemSchema and the new security fields', () => {
    const doc = buildOpenApi(richRouter(), { ...configured, openapiVersion: '3.2.0' }) as unknown as Record<string, any>
    assert.equal(doc.openapi, '3.2.0')
    assert.equal(doc.$self, 'https://example.test/openapi.json')
    assert.deepEqual(doc.servers, [{ name: 'prod', url: 'https://api.example.test', description: 'Production' }])
    assert.deepEqual(doc.tags[1], { name: 'partner', summary: 'Partner', parent: 'external', kind: 'audience' })
    assert.equal(doc.components.securitySchemes.oauth.oauth2MetadataUrl, 'https://auth.example.test/.well-known/oauth-authorization-server')
    assert.equal(doc.components.securitySchemes.oauth.deprecated, true)
    assert.ok(doc.components.securitySchemes.oauth.flows.deviceAuthorization)
    const feed = doc.paths['/feed'].get.responses['200']
    assert.equal(feed.summary, 'Live events')
    assert.deepEqual(Object.keys(feed.content['text/event-stream']), ['itemSchema'])
    assert.deepEqual(feed.content['text/event-stream'].itemSchema.properties, { at: { type: 'string' } })
    assert.equal(doc.paths['/users'].get.responses['200'].summary, 'All users')
  })

  it('drops every 3.2-only field under 3.1.0, even when the configuration sets them', () => {
    const doc = buildOpenApi(richRouter(), { ...configured }) as unknown as Record<string, any>
    const text = JSON.stringify(doc)
    assert.equal(doc.openapi, '3.1.0')
    for (const field of ['$self', '"name":"prod"', '"summary":"Partner"', '"parent"', '"kind"', 'oauth2MetadataUrl', '"deprecated":true', 'deviceAuthorization', 'itemSchema', '"summary":"Live events"', '"summary":"All users"']) {
      assert.equal(text.includes(field), false, `3.1 output must not contain ${field}`)
    }
    assert.deepEqual(doc.servers, [{ url: 'https://api.example.test', description: 'Production' }])
    assert.deepEqual(doc.tags[1], { name: 'partner' })
    assert.deepEqual(Object.keys(doc.paths['/feed'].get.responses['200'].content['text/event-stream']), ['schema'])
  })

  it('keeps the 3.1 default when no version is given', () => {
    const doc = buildOpenApi(richRouter(), { title: 'Feed', version: '2.0.0' })
    assert.equal(doc.openapi, '3.1.0')
    assert.equal('$self' in doc, false)
  })
})

describe('API contract checks', () => {
  it('acceptance: removing a response field on a minor release fails; on a major it passes', () => {
    const before = document(true, '1.4.0')
    const after = document(false, '1.5.0')
    const changes = diffOpenApi(before, after)
    const removed = changes.filter((change) => change.rule === 'response-property-removed')
    assert.ok(removed.length >= 1, JSON.stringify(changes))
    assert.ok(removed.every((change) => change.breaking))
    assert.equal(breakingAllowed('1.4.0', '1.5.0'), false, 'minor: not allowed')
    assert.equal(breakingAllowed('1.4.0', '2.0.0'), true, 'major: allowed')
  })

  it('flags new required request fields and removed operations; additions are not breaking', () => {
    const base = document()
    const router = createRouter()
    router.post('/users', { name: 'users.store', body: schema.object({ name: schema.string(), email: schema.string(), team: schema.string() }), response: User }, () => ({ id: 1, name: 'a', email: 'b' }))
    router.get('/teams', { name: 'teams.index' }, () => [])
    const head = buildOpenApi(router, { title: 'Users', version: '1.1.0' })
    const rules = diffOpenApi(base, head).map((change) => `${change.breaking ? '!' : ''}${change.rule}`)
    assert.ok(rules.includes('!request-property-added-required'))
    assert.ok(rules.includes('!operation-removed'))
    assert.ok(rules.includes('operation-added'))
  })
})

describe('Batch 3 OpenAPI features', () => {
  it('describeRoutes passes frozen route meta through and omits it when unset', () => {
    const router = createRouter()
    router.get('/a', { meta: { docs: { summary: 'Route A' } } }, () => 'a')
    router.get('/b', () => 'b')
    const described = describeRoutes(router)
    assert.deepEqual(described[0]?.meta, { docs: { summary: 'Route A' } })
    assert.equal(Object.isFrozen(described[0]?.meta), true)
    assert.equal(described[1]?.meta, undefined)
  })

  it('supports RouteDocs metadata, multi-status, non-JSON responses, and multipart bodies', () => {
    const router = createRouter()
    const Job = schema.object({ jobId: schema.string().uuid() }).describe('Async export job')

    const exportDocs: RouteDocs = {
      summary: 'Start CSV export',
      description: 'Queues a background export or returns CSV directly.',
      tags: ['Exports'],
      security: [{ bearerAuth: [] }],
      responses: {
        202: { description: 'Export queued', schema: Job, headers: { Location: { description: 'Job status URL', schema: schema.string() } } },
        204: { description: 'Nothing to export' },
      },
    }
    router.post('/exports', { name: 'exports.create', meta: { docs: exportDocs } }, () => '')

    router.get(
      '/exports/:id/file',
      {
        name: 'exports.download',
        params: schema.object({ id: schema.string() }),
        meta: {
          docs: {
            summary: 'Download CSV',
            responses: {
              200: { description: 'CSV payload', contentType: 'text/csv' },
              404: { $ref: 'NotFound' },
            },
          } satisfies RouteDocs,
        },
      },
      () => '',
    )

    router.get(
      '/exports/:id/bin',
      {
        name: 'exports.bin',
        params: schema.object({ id: schema.string() }),
        meta: {
          docs: {
            deprecated: true,
            security: [],
            responses: {
              200: { description: 'Binary stream', contentType: 'application/octet-stream' },
            },
          } satisfies RouteDocs,
        },
      },
      () => '',
    )

    router.post(
      '/uploads',
      {
        name: 'uploads.store',
        meta: {
          docs: {
            summary: 'Upload attachment',
            requestBody: {
              contentType: 'multipart/form-data',
              required: true,
              schema: {
                type: 'object',
                properties: { file: { type: 'string', format: 'binary' }, label: { type: 'string' } },
                required: ['file'],
              },
            },
            responses: { 201: { description: 'Uploaded', schema: schema.object({ key: schema.string() }) } },
          } satisfies RouteDocs,
        },
      },
      () => ({ key: 'x' }),
    )

    const doc = buildOpenApi(router, {
      title: 'Export API',
      version: '1.0.0',
      servers: [{ url: 'https://api.example.test', description: 'Production' }],
      tags: [{ name: 'Exports', description: 'CSV and binary exports' }],
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      security: [{ bearerAuth: [] }],
      responses: { NotFound: { description: 'Resource not found' } },
      schemas: { Job },
    })

    assert.deepEqual(doc.servers, [{ url: 'https://api.example.test', description: 'Production' }])
    assert.deepEqual(doc.tags, [{ name: 'Exports', description: 'CSV and binary exports' }])
    assert.deepEqual(doc.security, [{ bearerAuth: [] }])
    assert.ok(doc.components.securitySchemes?.bearerAuth)
    assert.deepEqual(doc.components.responses?.NotFound, { description: 'Resource not found' })
    assert.ok(doc.components.schemas.Job)

    const postExports = doc.paths['/exports']!.post!
    assert.equal(postExports.summary, 'Start CSV export')
    assert.deepEqual(postExports.tags, ['Exports'])
    assert.equal(postExports.responses['201'], undefined, 'explicit 202/204 replaces default POST 201')
    assert.deepEqual(postExports.responses['202']?.content?.['application/json']?.schema, { $ref: '#/components/schemas/Job' })
    assert.equal(postExports.responses['204']?.content, undefined)

    const download = doc.paths['/exports/{id}/file']!.get!
    assert.deepEqual(download.responses['200']?.content?.['text/csv']?.schema, { type: 'string' })
    assert.deepEqual(download.responses['404'], { $ref: '#/components/responses/NotFound' })

    const bin = doc.paths['/exports/{id}/bin']!.get!
    assert.equal(bin.deprecated, true)
    assert.deepEqual(bin.security, [])
    assert.deepEqual(bin.responses['200']?.content?.['application/octet-stream']?.schema, { type: 'string', format: 'binary' })

    const upload = doc.paths['/uploads']!.post!
    assert.ok(upload.requestBody?.content['multipart/form-data'])
    assert.equal(upload.requestBody?.required, true)

    // Client generation and diffing handle multipart and component $refs without error.
    const clientCode = generateClient(doc)
    assert.match(clientCode, /export interface Job/)
    assert.match(clientCode, /export type UploadsStoreBody = FormData/)
    assert.deepEqual(diffOpenApi(doc, doc), [])
  })

  it('filters excluded routes and skips alias routes by default', () => {
    const router = createRouter()
    router.get('/users', { name: 'users.index', aliases: ['/v1/users'] }, () => [])
    router.get('/health', { name: 'health.check' }, () => 'ok')
    router.get('/ops/metrics', { name: 'ops.metrics' }, () => 'ok')
    router.get('/internal/secret', { name: 'internal.secret' }, () => 'ok')
    router.get('/hidden', { meta: { docs: { exclude: true } satisfies RouteDocs } }, () => 'ok')

    const doc = buildOpenApi(router, {
      title: 'Filtered',
      version: '1.0.0',
      exclude: ['/health', '/ops/**', /^\/internal\//],
    })
    assert.deepEqual(Object.keys(doc.paths), ['/users'])

    const withAliases = buildOpenApi(router, {
      title: 'With Aliases',
      version: '1.0.0',
      exclude: (route) => route.entry.pattern !== '/users' && route.entry.pattern !== '/v1/users',
      includeAliases: true,
    })
    assert.deepEqual(Object.keys(withAliases.paths).toSorted(), ['/users', '/v1/users'])
  })

  it('renderOpenApiHtml produces strict-CSP HTML with matching SHA-256 hashes and XSS escaping', async () => {
    const router = createRouter()
    router.get(
      '/items',
      {
        name: 'items.index',
        meta: {
          docs: {
            summary: 'List <items> & </script><script>alert(1)</script>',
            tags: ['Items'],
          } satisfies RouteDocs,
        },
      },
      () => [],
    )
    const doc = buildOpenApi(router, {
      title: 'Items <API>',
      version: '2.0.0',
      tags: [{ name: 'Items', description: 'Item endpoints' }],
    })
    const rendered = renderOpenApiHtml(doc, { title: 'Custom <Title>' })

    assert.ok(!/\son[a-z]+\s*=/i.test(rendered.html), 'no inline event handlers')
    assert.ok(!/\sstyle\s*=/i.test(rendered.html), 'no inline style attributes')
    assert.ok(!/<script[^>]+src=/i.test(rendered.html), 'no external scripts')
    assert.ok(!/<link[^>]+stylesheet/i.test(rendered.html), 'no external stylesheets')

    const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(rendered.html)
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(rendered.html)
    assert.ok(styleMatch?.[1] && scriptMatch?.[1])
    const expectedStyleHash = `'sha256-${createHash('sha256').update(styleMatch[1], 'utf8').digest('base64')}'`
    const expectedScriptHash = `'sha256-${createHash('sha256').update(scriptMatch[1], 'utf8').digest('base64')}'`
    assert.deepEqual(rendered.styleHashes, [expectedStyleHash])
    assert.deepEqual(rendered.scriptHashes, [expectedScriptHash])
    assert.match(rendered.csp, /default-src 'none'/)
    assert.ok(rendered.csp.includes(`style-src ${expectedStyleHash}`))
    assert.ok(rendered.csp.includes(`script-src ${expectedScriptHash}`))

    const specMatch = /<script id="spec" type="application\/json">([\s\S]*?)<\/script>/.exec(rendered.html)
    assert.ok(specMatch?.[1])
    assert.ok(!specMatch[1].includes('</script>'), 'embedded JSON escapes <')
    const parsedSpec = JSON.parse(specMatch[1]) as OpenApiDocument
    assert.equal(parsedSpec.paths['/items']?.get?.summary, 'List <items> & </script><script>alert(1)</script>')

    // /docs endpoint serves the CSP header from renderOpenApiHtml.
    await using local = await createTestApp({
      environment: 'local',
      plugins: [http(), openapi({ title: 'Items', version: '2.0.0' })],
      routes: (r: Router) => {
        r.get('/ping', () => 'ok')
      },
    } as never)
    const res = await local.http.get('/docs')
    res.assertStatus(200)
    res.assertHeader('content-security-policy', /script-src 'sha256-/)
  })

  it('generate:openapi supports --html and --check', async () => {
    const dir = mkdtempSync(join(root, '.openapi-cmd-'))
    await using testApp = await createTestApp({
      environment: 'local',
      plugins: [http(), openapi({ title: 'Cmd API', version: '1.0.0' })],
      routes: (router: Router) => {
        router.get('/ping', { name: 'ping' }, () => ({ ok: true }))
      },
    } as never)
    try {
      const entry = testApp.app.extensions
        .get('command')
        .map((item) => item.args[0] as unknown as { name: string; definition: { run(ctx: unknown): Promise<number> } })
        .find((cmd) => cmd.name === 'generate:openapi')
      assert.ok(entry)

      const runCmd = async (flags: Record<string, unknown>) => {
        const errors: string[] = []
        const results: unknown[] = []
        const code = await entry.definition.run({
          args: {},
          flags,
          cwd: dir,
          output: {
            line: () => {},
            success: () => {},
            warn: () => {},
            error: (text: string) => errors.push(text),
            result: (data: unknown) => results.push(data),
          },
          app: async () => testApp.app,
        })
        return { code, errors, results }
      }

      const missingCheck = await runCmd({ out: 'openapi.json', html: 'docs/index.html', check: true })
      assert.equal(missingCheck.code, 1)

      const writeRun = await runCmd({ out: 'openapi.json', html: 'docs/index.html' })
      assert.equal(writeRun.code, 0)
      assert.match(readFileSync(join(dir, 'docs/index.html'), 'utf8'), /Cmd API/)

      const passCheck = await runCmd({ out: 'openapi.json', html: 'docs/index.html', check: true })
      assert.equal(passCheck.code, 0)

      writeFileSync(join(dir, 'docs/index.html'), '<html>stale</html>\n')
      const staleCheck = await runCmd({ out: 'openapi.json', html: 'docs/index.html', check: true })
      assert.equal(staleCheck.code, 1)
      assert.ok(staleCheck.errors.some((e) => e.includes('docs/index.html')))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
