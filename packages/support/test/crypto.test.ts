import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { Readable } from 'node:stream'
import { describe, it } from 'node:test'
import { hash, hashStream, hmac, randomString, randomToken, safeEqual, sha256, uuidv7 } from '../src/crypto.ts'
import { sleep } from '../src/async.ts'

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)

async function* asyncChunks(chunks: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) yield chunk
}

describe('support: hash', () => {
  const cases: [string, Parameters<typeof hash>[0], string, string][] = [
    ['sha256 of "abc" (FIPS 180-2)', 'sha256', 'abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['sha256 of the empty string', 'sha256', '', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    [
      'sha512 of "abc" (FIPS 180-2)',
      'sha512',
      'abc',
      'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
    ],
    ['sha1 of "abc" (interop only)', 'sha1', 'abc', 'a9993e364706816aba3e25717850c26c9cd0d89d'],
    ['md5 of "abc" (interop only)', 'md5', 'abc', '900150983cd24fb0d6963f7d28e17f72'],
  ]
  for (const [name, algorithm, input, expected] of cases) {
    it(`${name}`, () => assert.equal(hash(algorithm, input), expected))
  }

  it('sha384 of "abc" (FIPS 180-2)', () => {
    assert.equal(
      hash('sha384', 'abc'),
      'cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7',
    )
  })

  it('sha256 shortcut equals hash("sha256", ...)', () => {
    assert.equal(sha256('abc'), hash('sha256', 'abc'))
  })

  it('every string encoding matches Node for the same digest', () => {
    const digest = createHash('sha256').update('abc').digest()
    assert.equal(sha256('abc', 'hex'), digest.toString('hex'))
    assert.equal(sha256('abc', 'base64'), digest.toString('base64'))
    assert.equal(sha256('abc', 'base64url'), digest.toString('base64url'))
  })

  it("'buffer' returns a Buffer with the raw digest bytes", () => {
    const out = sha256('abc', 'buffer')
    assert.ok(Buffer.isBuffer(out))
    assert.equal(out.length, 32)
    assert.equal(out.toString('hex'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  it('a string and a Uint8Array of the same UTF-8 bytes hash identically', () => {
    assert.equal(sha256('héllo €'), sha256(enc('héllo €')))
  })

  it('multi-byte UTF-8 is hashed as UTF-8 bytes', () => {
    assert.equal(sha256('€'), createHash('sha256').update(Buffer.from([0xe2, 0x82, 0xac])).digest('hex'))
  })

  it('parity: sha256(x, base64url) === createHash(...).digest("base64url")', () => {
    const x = 'factoria parity'
    assert.equal(sha256(x, 'base64url'), createHash('sha256').update(x).digest('base64url'))
  })

  it('parity: hash("sha512", x, "buffer") === createHash("sha512").digest()', () => {
    const x = 'factoria parity'
    assert.deepEqual(hash('sha512', x, 'buffer'), createHash('sha512').update(x).digest())
  })
})

describe('support: hmac', () => {
  it('RFC 4231 test case 2 (HMAC-SHA-256, key "Jefe")', () => {
    assert.equal(
      hmac('sha256', 'Jefe', 'what do ya want for nothing?'),
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    )
  })

  it('RFC 2202 test case 2 (HMAC-SHA-1, key "Jefe")', () => {
    assert.equal(hmac('sha1', 'Jefe', 'what do ya want for nothing?'), 'effcdf6ae5eb2fa2d27416d5f184df9c259a7c79')
  })

  it("'buffer' returns a Buffer and base64url matches Node", () => {
    const out = hmac('sha256', 'Jefe', 'what do ya want for nothing?', 'buffer')
    assert.ok(Buffer.isBuffer(out))
    assert.equal(out.toString('hex'), '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843')
    assert.equal(
      hmac('sha256', 'k', 'd', 'base64url'),
      createHmac('sha256', 'k').update('d').digest('base64url'),
    )
  })

  it('accepts Uint8Array keys and data', () => {
    assert.equal(hmac('sha256', enc('Jefe'), enc('what do ya want for nothing?')), hmac('sha256', 'Jefe', 'what do ya want for nothing?'))
  })

  it('parity: hmac("sha256", key, x, "base64") === createHmac(...).digest("base64")', () => {
    assert.equal(hmac('sha256', 'secret', 'payload', 'base64'), createHmac('sha256', 'secret').update('payload').digest('base64'))
  })
})

describe('support: randomToken', () => {
  it('defaults to 32 bytes encoded as base64url (43 characters, URL-safe alphabet)', () => {
    const token = randomToken()
    assert.equal(token.length, 43)
    assert.match(token, /^[A-Za-z0-9_-]+$/)
  })

  it('hex encoding yields two characters per byte', () => {
    assert.equal(randomToken(16, 'hex').length, 32)
    assert.match(randomToken(16, 'hex'), /^[0-9a-f]+$/)
  })

  it('base64url encoding of N bytes has the length Node produces', () => {
    for (const bytes of [1, 2, 3, 12, 18, 24, 1024]) {
      assert.equal(randomToken(bytes).length, Buffer.alloc(bytes).toString('base64url').length)
    }
  })

  it('1000 tokens are all distinct', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 1000; i++) seen.add(randomToken())
    assert.equal(seen.size, 1000)
  })

  it('accepts the bounds 1 and 1024', () => {
    assert.equal(randomToken(1, 'hex').length, 2)
    assert.equal(randomToken(1024, 'hex').length, 2048)
  })

  for (const bad of [0, -1, 1025, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    it(`throws RangeError for bytes = ${String(bad)}`, () => {
      assert.throws(() => randomToken(bad), RangeError)
    })
  }
})

describe('support: safeEqual', () => {
  const cases: [string, string | Uint8Array, string | Uint8Array, boolean][] = [
    ['equal strings', 'secret-value', 'secret-value', true],
    ['different strings of the same length', 'secret-value', 'secret-valuX', false],
    ['different lengths, one a prefix of the other', 'abc', 'abcd', false],
    ['different lengths, the longer first', 'abcd', 'abc', false],
    ['two empty strings', '', '', true],
    ['an empty string against a non-empty one', '', 'a', false],
    ['a string against a Uint8Array of the same UTF-8 bytes', 'héllo €', enc('héllo €'), true],
    ['two Uint8Arrays with the same bytes', enc('same'), enc('same'), true],
    ['two Uint8Arrays with different bytes', enc('same'), enc('sane'), false],
    ['multi-byte UTF-8 equal', '日本語', '日本語', true],
    ['multi-byte UTF-8 different', '日本語', '日本誤', false],
    ['same characters, different UTF-8 byte length', 'é', 'é', true],
  ]
  for (const [name, a, b, expected] of cases) {
    it(name, () => {
      assert.equal(safeEqual(a, b), expected)
      assert.equal(safeEqual(b, a), expected)
    })
  }

  it('a string and a Uint8Array of different bytes do not match', () => {
    assert.equal(safeEqual('abc', enc('abd')), false)
  })
})

describe('support: randomString', () => {
  it('defaults to the 64 URL-safe characters', () => {
    assert.match(randomString(200), /^[A-Za-z0-9_-]{200}$/)
  })

  it('returns exactly the requested length', () => {
    for (const length of [1, 2, 7, 64, 257]) assert.equal(randomString(length).length, length)
  })

  it('counts characters, not UTF-16 units, for an emoji alphabet', () => {
    for (const length of [1, 5, 100]) {
      const symbols = Array.from(randomString(length, '😀😁'))
      assert.equal(symbols.length, length)
      assert.ok(symbols.every((symbol) => symbol === '😀' || symbol === '😁'))
    }
  })

  it('never yields a character outside a 3-character alphabet', () => {
    const sample = randomString(5000, 'xyz')
    assert.match(sample, /^[xyz]{5000}$/)
  })

  it('draws each character roughly uniformly (chi-square with a generous bound)', () => {
    // 7 symbols make the modulo bias matter most: 256 % 7 = 4, so a naive byte % 7 favours the first 4 symbols.
    const alphabet = 'abcdefg'
    const samples = 70_000
    const counts = new Map<string, number>([...alphabet].map((symbol) => [symbol, 0]))
    for (const symbol of randomString(samples, alphabet)) counts.set(symbol, (counts.get(symbol) ?? 0) + 1)
    const expected = samples / alphabet.length
    let chi = 0
    for (const count of counts.values()) chi += (count - expected) ** 2 / expected
    // 6 degrees of freedom; 22.46 is the 0.001 critical value, so a fair draw almost never fails.
    assert.ok(chi < 40, `chi-square ${chi.toFixed(2)} too high for a uniform draw`)
  })

  it('accepts a 2-character and a 256-character alphabet', () => {
    assert.equal(randomString(50, 'ab').length, 50)
    const all = Array.from({ length: 256 }, (_, code) => String.fromCharCode(code)).join('')
    assert.equal(randomString(300, all).length, 300)
  })

  it('rejects a non-positive or non-integer length with RangeError', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) assert.throws(() => randomString(bad), RangeError)
  })

  it('rejects an alphabet with fewer than 2 or more than 256 characters', () => {
    assert.throws(() => randomString(5, ''), RangeError)
    assert.throws(() => randomString(5, 'a'), RangeError)
    const tooMany = Array.from({ length: 257 }, (_, code) => String.fromCharCode(code)).join('')
    assert.throws(() => randomString(5, tooMany), RangeError)
  })

  it('rejects an alphabet with a repeated character', () => {
    assert.throws(() => randomString(5, 'aab'), RangeError)
  })
})

describe('support: uuidv7', () => {
  it('yields 100k ids that are strictly increasing as strings, even within one millisecond', () => {
    const ids = Array.from({ length: 100_000 }, () => uuidv7())
    for (let index = 1; index < ids.length; index++) {
      assert.ok(ids[index - 1]! < ids[index]!, `id ${index} is not after id ${index - 1}: ${ids[index - 1]} >= ${ids[index]}`)
    }
  })

  it('has version nibble 7 and the RFC 9562 variant (10xx)', () => {
    for (let index = 0; index < 1000; index++) {
      const id = uuidv7()
      assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    }
  })

  it('its timestamp matches Date.now within 1 ms', async () => {
    // A burst can borrow a few ms ahead of the clock; let the clock catch up first.
    await sleep(100)
    const before = Date.now()
    const id = uuidv7()
    const after = Date.now()
    const timestamp = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)
    assert.ok(timestamp >= before - 1 && timestamp <= after + 1, `timestamp ${timestamp} outside [${before - 1}, ${after + 1}]`)
  })

  it('stays strictly increasing when the clock moves backwards', (t) => {
    let now = 1_800_000_000_000
    t.mock.method(Date, 'now', () => now)
    const first = uuidv7()
    now -= 5_000
    const backwards = Array.from({ length: 1000 }, () => uuidv7())
    now -= 60_000
    const further = uuidv7()
    const sequence = [first, ...backwards, further]
    for (let index = 1; index < sequence.length; index++) {
      assert.ok(sequence[index - 1]! < sequence[index]!, `id ${index} is not after id ${index - 1}`)
    }
    assert.equal(first.replaceAll('-', '').slice(0, 12), (1_800_000_000_000).toString(16).padStart(12, '0'))
  })
})

describe('support: hashStream', () => {
  const chunks = [enc('the quick '), enc('brown fox '), enc('jumps over the lazy dog')]
  const concatenated = Buffer.concat(chunks)
  const expected = createHash('sha256').update(concatenated).digest('hex')

  it('equals hash of the concatenated chunks for an AsyncIterable', async () => {
    assert.equal(await hashStream(asyncChunks(chunks)), expected)
  })

  it('equals hash of the concatenated chunks for a web ReadableStream', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    })
    assert.equal(await hashStream(stream), expected)
  })

  it('equals hash of the concatenated chunks for a Node Readable', async () => {
    assert.equal(await hashStream(Readable.from(chunks)), expected)
  })

  it('supports the algorithm and encoding arguments', async () => {
    const digest = createHash('sha512').update(concatenated).digest()
    assert.equal(await hashStream(Readable.from(chunks), 'sha512', 'base64url'), digest.toString('base64url'))
    assert.deepEqual(await hashStream(Readable.from(chunks), 'sha512', 'buffer'), digest)
  })

  it('an empty source hashes to the digest of the empty input', async () => {
    assert.equal(await hashStream(Readable.from([])), sha256(''))
  })
})
