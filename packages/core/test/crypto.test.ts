import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { describe, it } from 'node:test'
import { createEncrypter, createHasher } from '../src/index.ts'

const newKey = () => `base64:${randomBytes(32).toString('base64')}`

describe('encryption', () => {
  it('round-trips strings and bytes in the v1 payload format', () => {
    const encrypter = createEncrypter({ key: newKey() })
    const payload = encrypter.encrypt('secret value', 'cookie')
    assert.match(payload, /^v1\.[\w-]+\.[\w-]+\.[\w-]+$/)
    assert.equal(encrypter.decrypt(payload, 'cookie'), 'secret value')
    assert.deepEqual([...encrypter.decryptBytes(encrypter.encrypt(new Uint8Array([1, 2, 3])))], [1, 2, 3])
    assert.notEqual(encrypter.encrypt('x'), encrypter.encrypt('x'))
  })

  it('fails with FCT_E030 for another purpose, tampering or garbage', () => {
    const encrypter = createEncrypter({ key: newKey() })
    const payload = encrypter.encrypt('value', 'a')
    assert.throws(() => encrypter.decrypt(payload, 'b'), { code: 'FCT_E030' })
    const [v, iv, data, tag] = payload.split('.')
    const flipped = `${v}.${iv}.${Buffer.from(randomBytes(4)).toString('base64url')}${data}.${tag}`
    assert.throws(() => encrypter.decrypt(flipped, 'a'), { code: 'FCT_E030' })
    assert.throws(() => encrypter.decrypt('not-a-payload'), { code: 'FCT_E030' })
    assert.throws(() => encrypter.decrypt(''), { code: 'FCT_E030' })
  })

  it('decrypts data from an old key after rotation, but not without previousKeys', () => {
    const oldKey = newKey()
    const payload = createEncrypter({ key: oldKey }).encrypt('rotate me')
    const rotated = createEncrypter({ key: newKey(), previousKeys: [oldKey] })
    assert.equal(rotated.decrypt(payload), 'rotate me')
    assert.throws(() => createEncrypter({ key: newKey() }).decrypt(payload), { code: 'FCT_E030' })
    assert.equal(rotated.decrypt(rotated.encrypt('new')), 'new')
  })

  it('blind indexes are deterministic per value and purpose, current key first, and hide the key', () => {
    const oldKey = newKey()
    const current = newKey()
    const rotated = createEncrypter({ key: current, previousKeys: [oldKey] })
    const indexes = rotated.blindIndexes?.('alice@example.test', 'users.email') ?? []
    assert.equal(indexes.length, 2)
    assert.deepEqual(rotated.blindIndexes?.('alice@example.test', 'users.email'), indexes)
    assert.notDeepEqual(rotated.blindIndexes?.('alice@example.test', 'posts.email'), indexes)
    assert.notEqual(rotated.blindIndexes?.('bob@example.test', 'users.email')?.[0], indexes[0])
    assert.deepEqual(createEncrypter({ key: oldKey }).blindIndexes?.('alice@example.test', 'users.email')?.[0], indexes[1])
    for (const index of indexes) {
      assert.match(index, /^[\w-]{43}$/)
      assert.ok(!index.includes(Buffer.from(current.slice(7), 'base64').toString('base64url')))
    }
  })

  it('rejects malformed keys with FCT_E031', () => {
    for (const key of [undefined, '', 'plain', `base64:${randomBytes(16).toString('base64')}`, 'base64:!!!']) {
      assert.throws(() => createEncrypter({ key }), { code: 'FCT_E031' })
    }
    assert.throws(() => createEncrypter({ key: newKey(), previousKeys: ['bad'] }), { code: 'FCT_E031', message: /APP_PREVIOUS_KEYS\[0\]/ })
  })
})

describe('hashing', () => {
  const fast = { memory: 64, passes: 1, parallelism: 1, tagLength: 32 }

  it('produces an argon2id PHC string and verifies it', async () => {
    const hasher = createHasher(fast)
    const hash = await hasher.make('correct horse')
    assert.match(hash, /^\$argon2id\$v=19\$m=64,t=1,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/)
    assert.equal(await hasher.verify(hash, 'correct horse'), true)
    assert.equal(await hasher.verify(hash, 'wrong'), false)
    assert.equal(await hasher.verify('garbage', 'correct horse'), false)
    assert.notEqual(await hasher.make('correct horse'), hash)
  })

  it('uses OWASP defaults when no options are given', () => {
    const hasher = createHasher()
    assert.equal(hasher.needsRehash('$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHRzb21lc2FsdA$' + 'A'.repeat(43)), false)
    assert.equal(hasher.needsRehash('$argon2id$v=19$m=64,t=1,p=1$c29tZXNhbHRzb21lc2FsdA$' + 'A'.repeat(43)), true)
  })

  it('rehashes on a valid verify when parameters changed', async () => {
    const old = createHasher(fast)
    const current = createHasher({ ...fast, passes: 2 })
    const hash = await old.make('pw')
    assert.equal(current.needsRehash(hash), true)
    assert.equal(old.needsRehash(hash), false)

    const result = await current.verifyAndRehash(hash, 'pw')
    assert.equal(result.valid, true)
    assert.ok(result.rehashed?.includes('t=2'))
    assert.equal(await current.verify(result.rehashed ?? '', 'pw'), true)

    assert.deepEqual(await current.verifyAndRehash(hash, 'wrong'), { valid: false, rehashed: undefined })
    assert.deepEqual(await old.verifyAndRehash(hash, 'pw'), { valid: true, rehashed: undefined })
  })
})
