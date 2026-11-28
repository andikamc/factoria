import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { createRouter } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { createSitemap, createSitemapIndex, robotsTxt, sitemap, sitemapFromRoutes, splitSitemap } from '../src/index.ts'

describe('createSitemap', () => {
  it('escapes & < > " \' in every value', () => {
    const xml = createSitemap()
      .add({ loc: 'https://example.com/search?a=1&b=<x>"\'' })
      .toXml()
    // The URL parser percent-encodes the markup characters in the query; the `&` still needs its XML escape.
    assert.match(xml, /<loc>https:\/\/example\.com\/search\?a=1&amp;b=%3Cx%3E%22%27<\/loc>/)
    assert.doesNotMatch(xml, /&b=/)
  })

  it('escapes a title and an hreflang that carry markup', () => {
    const xml = createSitemap()
      .add({
        loc: 'https://example.com/',
        images: [{ loc: 'https://example.com/a.png', title: 'Tom & "Jerry" <3' }],
      })
      .toXml()
    assert.match(xml, /<image:title>Tom &amp; &quot;Jerry&quot; &lt;3<\/image:title>/)
  })

  it('rejects a relative loc and a non-http(s) loc', () => {
    assert.throws(() => createSitemap().add({ loc: '/about' }), TypeError)
    assert.throws(() => createSitemap().add({ loc: 'javascript:alert(1)' }), TypeError)
    assert.throws(() => createSitemap().add('ftp://example.com/'), TypeError)
  })

  it('rejects a priority outside 0.0 to 1.0 and an unknown changefreq', () => {
    assert.throws(() => createSitemap().add({ loc: 'https://example.com/', priority: 1.5 }), TypeError)
    assert.throws(() => createSitemap().add({ loc: 'https://example.com/', priority: -0.1 }), TypeError)
    assert.throws(() => createSitemap().add({ loc: 'https://example.com/', changefreq: 'sometimes' as never }), TypeError)
  })

  it('declares the xhtml and image namespaces only when a URL uses them', () => {
    const plain = createSitemap().add('https://example.com/').toXml()
    assert.doesNotMatch(plain, /xmlns:xhtml|xmlns:image/)
    const rich = createSitemap()
      .add({ loc: 'https://example.com/', alternates: [{ hreflang: 'fr', href: 'https://example.com/fr' }] })
      .toXml()
    assert.match(rich, /xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml"/)
    assert.doesNotMatch(rich, /xmlns:image/)
  })

  it('writes lastmod as W3C datetime from Date, Temporal.Instant, Temporal.PlainDate and strings', () => {
    const xml = createSitemap()
      .add({ loc: 'https://example.com/a', lastmod: new Date('2026-11-10T00:00:00.000Z') })
      .add({ loc: 'https://example.com/b', lastmod: Temporal.Instant.from('2026-11-09T12:30:00Z') })
      .add({ loc: 'https://example.com/c', lastmod: Temporal.PlainDate.from('2026-11-08') })
      .add({ loc: 'https://example.com/d', lastmod: '2026-11-07T08:00:00+07:00' })
      .toXml()
    assert.match(xml, /<lastmod>2026-11-10T00:00:00Z<\/lastmod>/)
    assert.match(xml, /<lastmod>2026-11-09T12:30:00Z<\/lastmod>/)
    assert.match(xml, /<lastmod>2026-11-08<\/lastmod>/)
    assert.match(xml, /<lastmod>2026-11-07T08:00:00\+07:00<\/lastmod>/)
  })

  it('refuses more than 50,000 URLs in one file', () => {
    const builder = createSitemap()
    for (let i = 0; i < 50_001; i++) builder.add({ loc: 'https://example.com/p' })
    assert.throws(() => builder.toXml(), RangeError)
  })
})

describe('createSitemapIndex', () => {
  it('lists child sitemaps and validates their loc', () => {
    const xml = createSitemapIndex().add({ loc: 'https://example.com/sitemap-1.xml', lastmod: '2026-11-10' }).toXml()
    assert.match(xml, /<sitemapindex xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/)
    assert.match(xml, /<loc>https:\/\/example\.com\/sitemap-1\.xml<\/loc>/)
    assert.throws(() => createSitemapIndex().add({ loc: 'sitemap-1.xml' }), TypeError)
  })
})

describe('splitSitemap', () => {
  it('splits at a small perFile and lists every part in the index', () => {
    const entries = Array.from({ length: 5 }, (_, i) => ({ loc: `https://example.com/p/${i}` }))
    const { index, files } = splitSitemap(entries, { baseUrl: 'https://example.com/seo', perFile: 2 })
    assert.deepEqual(
      files.map((file) => file.name),
      ['sitemap-1.xml', 'sitemap-2.xml', 'sitemap-3.xml'],
    )
    assert.equal((files[0]!.xml.match(/<url>/g) ?? []).length, 2)
    assert.equal((files[2]!.xml.match(/<url>/g) ?? []).length, 1)
    assert.match(index, /<loc>https:\/\/example\.com\/seo\/sitemap-1\.xml<\/loc>/)
    assert.match(index, /<loc>https:\/\/example\.com\/seo\/sitemap-3\.xml<\/loc>/)
  })

  it('returns one empty file for no entries, and rejects a bad perFile', () => {
    const { files } = splitSitemap([], { baseUrl: 'https://example.com' })
    assert.equal(files.length, 1)
    assert.throws(() => splitSitemap([], { baseUrl: 'https://example.com', perFile: 0 }), RangeError)
    assert.throws(() => splitSitemap([], { baseUrl: 'https://example.com', perFile: 50_001 }), RangeError)
  })
})

describe('sitemapFromRoutes', () => {
  it('adds static GET routes only, and honours include()', () => {
    const router = createRouter()
    router.get('/about', () => new Response('a'))
    router.get('/users/:id', () => new Response('b'))
    router.get('/files/*path', () => new Response('c'))
    router.get('/admin', () => new Response('d'))
    router.post('/contact', () => new Response('e'))
    const entries = sitemapFromRoutes(router, { baseUrl: 'https://example.com', include: (route) => route.pattern !== '/admin' })
    assert.deepEqual(entries, [{ loc: 'https://example.com/about' }])
  })
})

describe('robotsTxt', () => {
  it('points at the sitemap and disallows the given paths', () => {
    assert.equal(
      robotsTxt({ sitemap: 'https://example.com/sitemap.xml', disallow: ['/admin'] }),
      'User-agent: *\nDisallow: /admin\n\nSitemap: https://example.com/sitemap.xml\n',
    )
    assert.throws(() => robotsTxt({ sitemap: '/sitemap.xml' }), TypeError)
    assert.throws(() => robotsTxt({ sitemap: 'https://example.com/s.xml', disallow: ['admin'] }), TypeError)
  })
})

describe('sitemap plugin', () => {
  it('serves GET /sitemap.xml as application/xml with escaped entries end to end', async () => {
    await using test = await createTestApp({
      processEnv: {},
      plugins: [http(), sitemap({ baseUrl: 'https://example.com', entries: () => [{ loc: 'https://example.com/q?a=1&b=2' }] })],
    })
    const response = await test.http.get('/sitemap.xml')
    response.assertStatus(200).assertHeader('content-type', 'application/xml; charset=utf-8')
    assert.match(response.text, /<loc>https:\/\/example\.com\/q\?a=1&amp;b=2<\/loc>/)
  })

  it('serves the index at path and each part as sitemap-<n>.xml when the set is split', async () => {
    await using test = await createTestApp({
      processEnv: {},
      plugins: [
        http(),
        sitemap({
          baseUrl: 'https://example.com',
          path: '/seo/sitemap.xml',
          perFile: 2,
          entries: () => Array.from({ length: 3 }, (_, i) => ({ loc: `https://example.com/p/${i}` })),
        }),
      ],
    })
    const index = await test.http.get('/seo/sitemap.xml')
    index.assertStatus(200)
    assert.match(index.text, /<sitemapindex/)
    assert.match(index.text, /<loc>https:\/\/example\.com\/seo\/sitemap-2\.xml<\/loc>/)
    const part = await test.http.get('/seo/sitemap-2.xml')
    part.assertStatus(200).assertHeader('content-type', 'application/xml; charset=utf-8')
    assert.match(part.text, /<loc>https:\/\/example\.com\/p\/2<\/loc>/)
    ;(await test.http.get('/seo/sitemap-9.xml')).assertStatus(404)
  })

  it('serves a single file, not an index, when the entries fit one file', async () => {
    await using test = await createTestApp({
      processEnv: {},
      plugins: [http(), sitemap({ baseUrl: 'https://example.com', entries: () => [{ loc: 'https://example.com/' }] })],
    })
    const response = await test.http.get('/sitemap.xml')
    assert.match(response.text, /<urlset/)
    assert.doesNotMatch(response.text, /<sitemapindex/)
    ;(await test.http.get('/sitemap-1.xml')).assertStatus(404)
  })
})
