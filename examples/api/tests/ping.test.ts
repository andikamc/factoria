import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import routes from '../app/routes.ts'

describe('GET /ping', () => {
  it('answers 200', async () => {
    await using testApp = await createTestApp({
      plugins: [http()],
      routes: (router) => routes.register(router),
    })
    const response = await testApp.http.get('/ping')
    response.assertStatus(200)
    assert.equal(response.text, 'pong')
  })
})
