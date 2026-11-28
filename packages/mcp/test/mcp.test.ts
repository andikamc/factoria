import { strict as assert } from 'node:assert'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import { createApp } from '@factoria-js/core'
import { database, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { createMcpHandler, recordLastError, serveMcp } from '../src/index.ts'

async function bootApp() {
  const app = createApp({
    name: 'mcp-sample',
    environment: 'test',
    debug: false,
    processEnv: {},
    plugins: [http(), database({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })],
    config: { services: { stripe: { secret: 'sk_live_abc', publicKey: 'pk_1' } } },
  } as never)
  await app.run()
  const router = app.container.make('http.router')
  router.get('/users/:id', { name: 'users.show' }, () => ({}))
  router.post('/users', { name: 'users.store' }, () => ({}))
  await (app.container.make('db') as { rawQuery(sql: string): Promise<unknown> }).rawQuery('create table users (id integer primary key, email text not null)')
  return app
}

/** A minimal MCP client over a pair of streams, speaking newline-delimited JSON-RPC. */
function client(input: PassThrough, output: PassThrough) {
  let buffer = ''
  const waiting = new Map<number, (message: Record<string, unknown>) => void>()
  output.on('data', (chunk: Buffer) => {
    buffer += chunk.toString()
    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>
      buffer = buffer.slice(newline + 1)
      waiting.get(message.id as number)?.(message)
    }
  })
  let id = 0
  return {
    request(method: string, params: Record<string, unknown> = {}) {
      const current = ++id
      const reply = new Promise<Record<string, unknown>>((resolve) => waiting.set(current, resolve))
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: current, method, params })}\n`)
      return reply
    },
    notify(method: string) {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`)
    },
  }
}

describe('AI-agent server (MCP)', () => {
  it('acceptance: an MCP client lists routes over stdio', async () => {
    const app = await bootApp()
    const input = new PassThrough()
    const output = new PassThrough()
    const serving = serveMcp({ app, input, output })
    try {
      const mcp = client(input, output)
      const init = (await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).result as { protocolVersion: string; capabilities: { tools: unknown } }
      assert.equal(init.protocolVersion, '2025-06-18')
      assert.ok(init.capabilities.tools)
      mcp.notify('notifications/initialized')

      const listed = (await mcp.request('tools/list')).result as { tools: { name: string }[] }
      assert.deepEqual(listed.tools.map((tool) => tool.name).toSorted(), [
        'app_info',
        'config',
        'database_schema',
        'get_export_run',
        'last_error',
        'list_export_runs',
        'list_import_batches',
        'list_routes',
      ])

      const routes = (await mcp.request('tools/call', { name: 'list_routes', arguments: {} })).result as { structuredContent: { routes: { method: string; pattern: string; name: string }[] } }
      assert.deepEqual(routes.structuredContent.routes.map((route) => `${route.method} ${route.pattern} ${route.name}`).toSorted(), ['GET /users/:id users.show', 'POST /users users.store'])
    } finally {
      input.end()
      await serving
      await app.shutdown('done')
    }
  })

  it('exposes the schema and redacted config; reports the last error; rejects unknown methods', async () => {
    const app = await bootApp()
    try {
      const handle = createMcpHandler({ app })
      const call = async (name: string) => ((await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } })) as { result: { structuredContent: Record<string, unknown> } }).result.structuredContent
      const schema = (await call('database_schema')) as { tables: Record<string, { name: string; nullable: boolean }[]> }
      assert.deepEqual(schema.tables.users?.map((column) => `${column.name}:${column.nullable}`), ['id:true', 'email:false'])
      const config = JSON.stringify(await call('config'))
      assert.ok(!config.includes('sk_live_abc'), 'secrets are redacted')
      recordLastError(Object.assign(new Error('boom'), { code: 'FCT_E070' }))
      assert.deepEqual({ ...(await call('last_error')), at: undefined }, { at: undefined, name: 'Error', message: 'boom', code: 'FCT_E070' })
      const unknown = (await handle({ jsonrpc: '2.0', id: 2, method: 'resources/write' })) as { error: { code: number } }
      assert.equal(unknown.error.code, -32601)
      assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined, 'notifications get no reply')
    } finally {
      await app.shutdown('done')
    }
  })

  it('reports: export runs and import batches are readable, and a missing table says how to create it', async () => {
    const app = await bootApp()
    try {
      const handle = createMcpHandler({ app })
      const call = async (name: string, args: Record<string, unknown> = {}) =>
        ((await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })) as { result: { structuredContent: Record<string, unknown> } }).result.structuredContent

      const missing = (await call('list_export_runs')) as { error: string; hint: string }
      assert.match(missing.hint, /reportsMigration/)

      const db = app.container.make('db') as { rawQuery(sql: string, bindings?: readonly unknown[]): Promise<unknown> }
      await db.rawQuery('create table export_runs (id text primary key, export_key text, user_id text, status text, row_count integer, byte_count integer, error text, attempts integer, created_at text, started_at text, finished_at text, expires_at text)')
      await db.rawQuery("insert into export_runs values ('r1', 'orders.csv', '7', 'done', 12, 340, null, 1, '2026-11-06T10:00:00Z', '2026-11-06T10:00:01Z', '2026-11-06T10:00:02Z', null)")
      await db.rawQuery("insert into export_runs values ('r2', 'stock.csv', '7', 'failed', 0, 0, 'the query died', 2, '2026-11-06T10:05:00Z', '2026-11-06T10:05:01Z', '2026-11-06T10:05:03Z', null)")

      const all = (await call('list_export_runs')) as { count: number; runs: { id: string; status: string; rows: number }[] }
      assert.equal(all.count, 2)
      const failed = (await call('list_export_runs', { status: 'failed' })) as { count: number; runs: { id: string; error: string }[] }
      assert.deepEqual(failed.runs.map((run) => [run.id, run.error]), [['r2', 'the query died']])
      const one = (await call('get_export_run', { id: 'r1' })) as { id: string; rows: number; bytes: number }
      assert.equal(one.rows, 12)
      assert.equal(one.bytes, 340)
      assert.match(((await call('get_export_run', { id: 'nope' })) as { error: string }).error, /No export run/)
      await db.rawQuery('create table import_batches (id text primary key, name text, status text, rejected_count integer, created_at text)')
      await db.rawQuery("insert into import_batches values ('b1', 'users.csv', 'staged', 3, '2026-11-06T11:00:00Z')")
      const batches = (await call('list_import_batches')) as { count: number; batches: { id: string; rejected: number }[] }
      assert.deepEqual(batches.batches.map((batch) => [batch.id, batch.rejected]), [['b1', 3]])
    } finally {
      await app.shutdown('done')
    }
  })
})
