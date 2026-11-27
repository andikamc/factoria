import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Post } from '../app/models/post.ts'
import { testApp } from './support/app.ts'

// The browser sends Sec-Fetch-Site on a form post; the csrf middleware accepts same-origin requests.
const sameOrigin = { 'sec-fetch-site': 'same-origin' }

describe('posts', () => {
  it('lists only published posts', async () => {
    await using app = await testApp()
    await Post.create({ title: 'Live', slug: 'live', body: 'x', publishedAt: Temporal.Now.instant() })
    await Post.create({ title: 'Draft', slug: 'draft', body: 'x', publishedAt: null })
    const page = (await app.http.get('/posts')).assertStatus(200)
    assert.match(page.text, /Live/)
    assert.doesNotMatch(page.text, /Draft/)
  })

  it('creates a post from the form and redirects to it', async () => {
    await using app = await testApp()
    const created = await app.http.post('/posts', { headers: sameOrigin, form: { title: 'Hello world', body: 'First!', publish: '1' } })
    created.assertStatus(303).assertHeader('location', '/posts/hello-world')
    const shown = (await app.http.get('/posts/hello-world')).assertStatus(200)
    assert.match(shown.text, /<h1>Hello world<\/h1>/)
  })

  it('shows the form again with its errors when the input is invalid', async () => {
    await using app = await testApp()
    const page = await app.http.post('/posts', { headers: sameOrigin, form: { title: 'Hi', body: '' } })
    page.assertStatus(422)
    assert.match(page.text, /class="error"/)
    assert.match(page.text, /value="Hi"/, 'what was typed is kept')
    assert.equal(await Post.query().count(), 0)
  })

  it('refuses a cross-site form post (CSRF)', async () => {
    await using app = await testApp()
    ;(await app.http.post('/posts', { headers: { 'sec-fetch-site': 'cross-site' }, form: { title: 'Hello world', body: 'x' } })).assertProblem(403, 'FCT_E091')
  })

  it('escapes what users typed', async () => {
    await using app = await testApp()
    await Post.create({ title: 'Safe', slug: 'safe', body: '<script>alert(1)</script>', publishedAt: null })
    const page = (await app.http.get('/posts/safe')).assertStatus(200)
    assert.match(page.text, /&lt;script&gt;/)
    assert.doesNotMatch(page.text, /<script>alert/)
  })

  it('answers 404 for an unknown post', async () => {
    await using app = await testApp()
    ;(await app.http.get('/posts/nothing-here')).assertStatus(404)
  })
})
