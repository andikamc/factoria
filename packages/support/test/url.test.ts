import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  isAbsoluteUrl,
  isRelativeUrl,
  isSafeRedirect,
  joinUrl,
  safeRedirect,
  withQuery,
  withoutTrailingSlash,
  withTrailingSlash,
} from '../src/url.ts'

const ALLOW = { allowedHosts: ['allowed.com', '.example.com'] } as const

/**
 * Open-redirect payloads, grouped by the bypass families of the OWASP "Unvalidated Redirects and Forwards" cheat sheet
 * (https://cheatsheetseries.owasp.org/cheatsheets/Unvalidated_Redirects_and_Forwards_Cheat_Sheet.html). That page's
 * validation advice (reject userinfo and ambiguous input, compare the parsed host) motivates the rest. The cheat sheet's
 * own payload table was not retrieved, so this list is compiled from those families, not copied from it.
 * Each payload is asserted on its own so a failure names the payload.
 */
const OPEN_REDIRECT_PAYLOADS: readonly string[] = [
  // protocol-relative and backslash forms
  '//evil.com',
  '///evil.com',
  '/\\evil.com',
  '\\\\evil.com',
  '\\/evil.com',
  '/\\t/evil.com',
  // ASCII tab, newline and CR inside the path (browsers strip them)
  '/\t/evil.com',
  '/\n/evil.com',
  '/\r/evil.com',
  '/%09/evil.com',
  '/%0a/evil.com',
  '/%0d/evil.com',
  '/%09%0a%0d/evil.com',
  // percent-encoded slashes and backslashes that a browser decodes
  '/%2f%2fevil.com',
  '/%2F%2Fevil.com',
  '/%2f/evil.com',
  '/%5cevil.com',
  '/%5Cevil.com',
  // scheme-only and dangerous schemes, any case
  'https:evil.com',
  'https:/evil.com',
  'javascript:alert(1)',
  'JavaScript:alert(1)',
  'JAVASCRIPT:alert(document.cookie)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  'file:///etc/passwd',
  'file://localhost/etc/passwd',
  'ftp://allowed.com/x',
  'mailto:a@allowed.com',
  // userinfo that moves the real host
  'https://allowed.com@evil.com',
  'https://allowed.com:x@evil.com',
  'https://evil.com\\@allowed.com',
  'https://evil.com%5c@allowed.com',
  'https://allowed.com%40evil.com',
  'http://evil.com#@allowed.com',
  // hosts that merely look like the allowed one
  'https://evil.com/allowed.com',
  'https://allowed.com.evil.com',
  'https://evil-allowed.com',
  'https://badexample.com',
  'https://127.0.0.1',
  'http://[::1]/',
  // IDN and punycode: a lookalike host is not the allowed host
  'https://ex\u0430mple.com',
  'https://xn--exmple-cua.com',
]

describe('url: isAbsoluteUrl and isRelativeUrl', () => {
  it('classifies absolute URLs by scheme', () => {
    assert.equal(isAbsoluteUrl('https://a.test'), true)
    assert.equal(isAbsoluteUrl('mailto:a@b.test'), true)
    assert.equal(isAbsoluteUrl('javascript:1'), true)
    assert.equal(isAbsoluteUrl('//a.test'), false)
    assert.equal(isAbsoluteUrl('/x'), false)
    assert.equal(isAbsoluteUrl('users?page=2'), false)
    assert.equal(isAbsoluteUrl(''), false)
  })

  it('classifies relative references: no scheme, not protocol-relative', () => {
    assert.equal(isRelativeUrl('/x'), true)
    assert.equal(isRelativeUrl('users?page=2'), true)
    assert.equal(isRelativeUrl(''), true)
    assert.equal(isRelativeUrl('https://a.test'), false)
    assert.equal(isRelativeUrl('//a.test'), false)
    assert.equal(isRelativeUrl('/\\a.test'), false)
    assert.equal(isRelativeUrl('javascript:1'), false)
  })
})

describe('url: joinUrl', () => {
  it('joins with exactly one slash between parts, whatever the slashes around them', () => {
    assert.equal(joinUrl('https://api.test/v1/', 'users', '42'), 'https://api.test/v1/users/42')
    assert.equal(joinUrl('https://api.test/v1', 'users', '42'), 'https://api.test/v1/users/42')
    assert.equal(joinUrl('https://a.test/', '/x/', '/y'), 'https://a.test/x/y')
    assert.equal(joinUrl('https://a.test/x//', 'y//z'), 'https://a.test/x/y/z')
  })

  it('keeps the base scheme and host, and works on a relative base', () => {
    assert.equal(joinUrl('/api', 'users'), '/api/users')
    assert.equal(joinUrl('api', 'users'), 'api/users')
    assert.equal(joinUrl('https://a.test', 'x'), 'https://a.test/x')
  })

  it('keeps the base query only when no segment has its own query', () => {
    assert.equal(joinUrl('https://a.test/x?k=1', 'y'), 'https://a.test/x/y?k=1')
    assert.equal(joinUrl('https://a.test/x?k=1', 'y?z=2'), 'https://a.test/x/y?z=2')
  })

  it('keeps the base hash, and a segment hash replaces it', () => {
    assert.equal(joinUrl('https://a.test/x#top', 'y'), 'https://a.test/x/y#top')
    assert.equal(joinUrl('https://a.test/x#top', 'y#bottom'), 'https://a.test/x/y#bottom')
  })

  it('returns the base unchanged when there are no segments', () => {
    assert.equal(joinUrl('https://a.test/x/'), 'https://a.test/x/')
    assert.equal(joinUrl('/x?q=1#h'), '/x?q=1#h')
  })

  it('refuses a segment that would leave the base, naming the segment', () => {
    const refused = [
      '..',
      'a/../../b',
      'x..y',
      '.',
      '%2e',
      '%2e%2e',
      '%2E%2E',
      'a/%2e%2e/b',
      'http:evil.test',
      'https://evil.test',
      'javascript:alert(1)',
      '//evil.test',
      '\\evil',
      'a\\b',
      'a\nb',
      'a\u0000b',
    ]
    for (const segment of refused) {
      assert.throws(() => joinUrl('https://a.test/x', 'ok', segment), /segment 1 /, JSON.stringify(segment))
    }
  })

  it('refuses a base that is protocol-relative, and a segment that is not a string', () => {
    assert.throws(() => joinUrl('//evil.test/x', 'y'), TypeError)
    assert.throws(() => joinUrl('https://a.test', 42 as unknown as string), /segment 0 must be a string/)
  })
})

describe('url: withQuery', () => {
  it('appends repeated keys for arrays and stringifies numbers and booleans', () => {
    assert.equal(withQuery('/users', { page: 2, tag: ['a', 'b'], on: true }), '/users?page=2&tag=a&tag=b&on=true')
  })

  it('skips undefined, keeps null as an empty value, and removes a key given an empty array', () => {
    assert.equal(withQuery('/x', { a: undefined, b: null }), '/x?b=')
    assert.equal(withQuery('/x?tag=a', { tag: [] }), '/x')
  })

  it('replaces the values of an existing key in place and keeps the other keys', () => {
    assert.equal(withQuery('/x?page=1&keep=y', { page: 3 }), '/x?page=3&keep=y')
  })

  it('keeps the hash last', () => {
    assert.equal(withQuery('/x#top', { a: 1 }), '/x?a=1#top')
  })

  it('preserves the input form: absolute stays absolute, relative stays relative', () => {
    assert.equal(withQuery('https://a.test/x#h', { q: 'a b' }), 'https://a.test/x?q=a+b#h')
    assert.equal(withQuery('docs/page', { v: 1 }), 'docs/page?v=1')
    assert.equal(withQuery('?x=1', { y: 2 }), '?x=1&y=2')
    assert.equal(withQuery('/', { a: 1 }), '/?a=1')
  })

  it('refuses a dot segment in the input, which the URL parser would move', () => {
    assert.throws(() => withQuery('/a/../b', {}), /dot segment/)
    assert.throws(() => withQuery('https://a.test/%2e%2e/b', {}), /dot segment/)
  })

  it('refuses whitespace, control characters, backslashes and protocol-relative input', () => {
    assert.throws(() => withQuery(' /x', {}), TypeError)
    assert.throws(() => withQuery('/x\n', {}), TypeError)
    assert.throws(() => withQuery('/x\\y', {}), TypeError)
    assert.throws(() => withQuery('//evil.test/x', {}), TypeError)
  })
})

describe('url: withTrailingSlash and withoutTrailingSlash', () => {
  it('adds one slash to the path only', () => {
    assert.equal(withTrailingSlash('/docs'), '/docs/')
    assert.equal(withTrailingSlash('/docs/'), '/docs/')
    assert.equal(withTrailingSlash('/'), '/')
    assert.equal(withTrailingSlash('/docs?a=/b'), '/docs/?a=/b')
    assert.equal(withTrailingSlash('/docs#/x'), '/docs/#/x')
    assert.equal(withTrailingSlash('https://a.test'), 'https://a.test/')
    assert.equal(withTrailingSlash('docs'), 'docs/')
  })

  it('removes every trailing slash from the path, and the root stays /', () => {
    assert.equal(withoutTrailingSlash('/docs/'), '/docs')
    assert.equal(withoutTrailingSlash('/docs//'), '/docs')
    assert.equal(withoutTrailingSlash('/'), '/')
    assert.equal(withoutTrailingSlash('https://a.test/'), 'https://a.test/')
    assert.equal(withoutTrailingSlash('docs/'), 'docs')
  })

  it('never changes a slash inside the query or the hash', () => {
    assert.equal(withoutTrailingSlash('/docs/?a=/'), '/docs?a=/')
    assert.equal(withoutTrailingSlash('/docs/#x/'), '/docs#x/')
    assert.equal(withTrailingSlash('/docs?next=/a/'), '/docs/?next=/a/')
  })
})

describe('url: round trips', () => {
  it('withoutTrailingSlash undoes withTrailingSlash on a slash-less path', () => {
    for (const url of ['/docs', 'https://a.test/docs?x=1#h', 'docs']) {
      assert.equal(withoutTrailingSlash(withTrailingSlash(url)), url)
    }
  })

  it('withQuery is idempotent for the same parameters', () => {
    const once = withQuery('/x?keep=1', { page: 2, tag: ['a', 'b'], empty: null })
    assert.equal(withQuery(once, { page: 2, tag: ['a', 'b'], empty: null }), once)
  })

  it('joining segments one at a time equals joining them at once', () => {
    assert.equal(joinUrl(joinUrl('https://a.test/v1', 'users'), '42'), joinUrl('https://a.test/v1', 'users', '42'))
  })
})

describe('url: isSafeRedirect accepts', () => {
  it('same-origin paths that start with one slash', () => {
    for (const path of ['/', '/dashboard', '/a?b=c#d', '/%41', '/path%20with%20space', '/a%2Fb', '/?next=https://evil.test']) {
      assert.equal(isSafeRedirect(path), true, path)
    }
  })

  it('an absolute URL whose host is listed exactly, in any case, with any port', () => {
    assert.equal(isSafeRedirect('https://allowed.com/x', ALLOW), true)
    assert.equal(isSafeRedirect('http://ALLOWED.com:8080/', ALLOW), true)
    assert.equal(isSafeRedirect('https://allowed.com.', ALLOW), true)
  })

  it('subdomains of a `.domain` entry, and the domain itself', () => {
    assert.equal(isSafeRedirect('https://example.com', ALLOW), true)
    assert.equal(isSafeRedirect('https://a.b.example.com/x', ALLOW), true)
  })

  it('an exact origin from allowedOrigins, with its scheme and port', () => {
    const options = { allowedOrigins: ['https://app.example.org:8443'] }
    assert.equal(isSafeRedirect('https://app.example.org:8443/x', options), true)
    assert.equal(isSafeRedirect('https://app.example.org:8443', options), true)
  })
})

describe('url: isSafeRedirect refuses', () => {
  it('every open-redirect payload, one assertion each', () => {
    for (const payload of OPEN_REDIRECT_PAYLOADS) {
      assert.equal(isSafeRedirect(payload, ALLOW), false, JSON.stringify(payload))
      assert.equal(isSafeRedirect(payload), false, `no options: ${JSON.stringify(payload)}`)
    }
  })

  it('the empty string, leading or trailing whitespace, and control characters', () => {
    for (const value of ['', ' /x', '/x ', '\t/x', '\n/x', '/x\r', '/x\u0000', '/x\u007f', ' https://allowed.com/x']) {
      assert.equal(isSafeRedirect(value, ALLOW), false, JSON.stringify(value))
    }
  })

  it('a host that is not listed, even if it is a real site', () => {
    assert.equal(isSafeRedirect('https://evil.test', ALLOW), false)
    assert.equal(isSafeRedirect('https://example.com.evil.test', ALLOW), false)
    assert.equal(isSafeRedirect('https://allowed.com', {}), false)
  })

  it('an allowedOrigins origin with a different scheme or port', () => {
    const options = { allowedOrigins: ['https://app.example.org:8443'] }
    assert.equal(isSafeRedirect('https://app.example.org/x', options), false)
    assert.equal(isSafeRedirect('http://app.example.org:8443/x', options), false)
  })

  it('non-string input', () => {
    assert.equal(isSafeRedirect(undefined as unknown as string), false)
    assert.equal(isSafeRedirect(null as unknown as string), false)
  })

  it('an allowedOrigins entry that is not an http(s) origin', () => {
    assert.throws(() => isSafeRedirect('https://allowed.com/x', { allowedOrigins: ['javascript:alert(1)'] }), TypeError)
  })
})

describe('url: safeRedirect', () => {
  it('returns the target when it is safe', () => {
    assert.equal(safeRedirect('/dashboard', '/home'), '/dashboard')
    assert.equal(safeRedirect('https://allowed.com/x', '/home', ALLOW), 'https://allowed.com/x')
  })

  it('returns the fallback when the target is not safe', () => {
    assert.equal(safeRedirect('//evil.com', '/home'), '/home')
    assert.equal(safeRedirect('https://evil.test', '/'), '/')
    assert.equal(safeRedirect('', '/home'), '/home')
    assert.equal(safeRedirect('javascript:alert(1)', '/home'), '/home')
  })

  it('throws when the fallback itself is not safe, so a bad default fails at the call', () => {
    assert.throws(() => safeRedirect('/x', 'https://evil.test'), /fallback/)
    assert.throws(() => safeRedirect('/x', '//evil.com'), TypeError)
  })
})
