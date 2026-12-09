import { strict as assert } from 'node:assert'
import { mkdtemp, readFile, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { expectGolden, fakeHttpServer } from '../src/index.ts'

describe('expectGolden', () => {
  it('writes canonical JSON with sorted keys, 2-space indent and a trailing newline', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fct-golden-'))
    try {
      const file = join(dir, 'nested', 'out.json')
      await expectGolden(file, { b: 1n, a: { z: undefined, y: [2, 1] } })
      assert.equal(await readFile(file, 'utf8'), '{\n  "a": {\n    "y": [\n      2,\n      1\n    ]\n  },\n  "b": "1"\n}\n')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('applies toJSON before comparing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fct-golden-'))
    try {
      const file = join(dir, 'date.json')
      await expectGolden(file, { when: { toJSON: () => '2026-01-02' } })
      await expectGolden(file, { when: '2026-01-02' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rewrites the file when update is set', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fct-golden-'))
    try {
      const file = join(dir, 'update.json')
      await expectGolden(file, { v: 1 })
      await expectGolden(file, { v: 2 }, { update: true })
      assert.equal(JSON.parse(await readFile(file, 'utf8')).v, 2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('names the file and FCT_UPDATE_GOLDEN=1 on a mismatch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fct-golden-'))
    try {
      const file = join(dir, 'mismatch.json')
      await expectGolden(file, { v: 1 })
      await assert.rejects(expectGolden(file, { v: 2 }), (error: unknown) => {
        const message = error instanceof Error ? error.message : ''
        return error instanceof assert.AssertionError && message.includes(file) && message.includes('FCT_UPDATE_GOLDEN=1')
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('fakeHttpServer', () => {
  it('answers 404 by default and records the request', async () => {
    const server = await fakeHttpServer()
    try {
      const response = await fetch(`${server.url}/missing`)
      assert.equal(response.status, 404)
      assert.equal(server.requests.length, 1)
      assert.equal(server.requests[0]?.method, 'GET')
      assert.equal(server.requests[0]?.url, '/missing')
    } finally {
      await server.close()
    }
  })

  it('records a POST body and uses the handler response', async () => {
    const server = await fakeHttpServer(async (request) => new Response(`got ${await request.text()}`, { status: 201, headers: { 'x-test': 'yes' } }))
    try {
      const response = await fetch(`${server.url}/items`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hello' })
      assert.equal(response.status, 201)
      assert.equal(response.headers.get('x-test'), 'yes')
      assert.equal(await response.text(), 'got hello')
      assert.equal(new TextDecoder().decode(server.requests[0]?.body), 'hello')
      assert.equal(server.requests[0]?.headers.get('content-type'), 'text/plain')
    } finally {
      await server.close()
    }
  })

  it('closes when disposed with await using', async () => {
    let url = ''
    {
      await using server = await fakeHttpServer()
      url = server.url
      await fetch(url)
    }
    await assert.rejects(fetch(url))
  })
})
