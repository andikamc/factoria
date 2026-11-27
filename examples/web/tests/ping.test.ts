import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { testApp } from './support/app.ts'

describe('GET /ping', () => {
  it('answers 200', async () => {
    await using app = await testApp()
    const response = await app.http.get('/ping')
    response.assertStatus(200)
    assert.equal(response.text, 'pong')
  })
})
