import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { signToken, verifyToken } from '../src/index.ts'

const SECRET = 'x'.repeat(32)
const OTHER = 'y'.repeat(32)

function clock(start: number): { now: () => number; set: (value: number) => void } {
  let current = start
  return { now: () => current, set: (value) => (current = value) }
}

describe('signed tokens', () => {
  it('round-trips claims while unexpired', () => {
    const time = clock(1_000)
    const token = signToken({ user: 'ana', admin: false, tries: 2 }, { secret: SECRET, ttlMs: 5_000, now: time.now })
    const claims = verifyToken(token, { secret: SECRET, now: time.now })
    assert.deepEqual(claims, { user: 'ana', admin: false, tries: 2, exp: 6_000 })
  })

  it('refuses a tampered payload', () => {
    const token = signToken({ user: 'ana' }, { secret: SECRET, ttlMs: 60_000 })
    const [, signature] = token.split('.')
    const forged = Buffer.from(JSON.stringify({ user: 'root', exp: Date.now() + 60_000 })).toString('base64url')
    assert.equal(verifyToken(`${forged}.${signature}`, { secret: SECRET }), undefined)
  })

  it('refuses a tampered signature', () => {
    const token = signToken({ user: 'ana' }, { secret: SECRET, ttlMs: 60_000 })
    const [payload, signature] = token.split('.') as [string, string]
    const flipped = `${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`
    assert.equal(verifyToken(`${payload}.${flipped}`, { secret: SECRET }), undefined)
    assert.equal(verifyToken(`${payload}.${signature.slice(0, -2)}`, { secret: SECRET }), undefined)
  })

  it('refuses an expired token, exactly at the expiry instant', () => {
    const time = clock(0)
    const token = signToken({ user: 'ana' }, { secret: SECRET, ttlMs: 1_000, now: time.now })
    time.set(999)
    assert.ok(verifyToken(token, { secret: SECRET, now: time.now }))
    time.set(1_000)
    assert.equal(verifyToken(token, { secret: SECRET, now: time.now }), undefined)
  })

  it('refuses a token whose expected claim differs or is missing', () => {
    const token = signToken({ scope: 'export', user: 'ana' }, { secret: SECRET, ttlMs: 60_000 })
    assert.ok(verifyToken(token, { secret: SECRET, expect: { scope: 'export', user: 'ana' } }))
    assert.equal(verifyToken(token, { secret: SECRET, expect: { scope: 'admin' } }), undefined)
    assert.equal(verifyToken(token, { secret: SECRET, expect: { role: 'x' } }), undefined)
  })

  it('refuses a token signed with another secret', () => {
    const token = signToken({ user: 'ana' }, { secret: SECRET, ttlMs: 60_000 })
    assert.equal(verifyToken(token, { secret: OTHER }), undefined)
  })

  it('refuses a secret shorter than 32 characters with FCT_E031, on sign and verify', () => {
    assert.throws(() => signToken({ user: 'ana' }, { secret: 'short', ttlMs: 1_000 }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E031')
    assert.throws(() => verifyToken('a.b', { secret: 'short' }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E031')
  })

  it('rejects a claim named exp and a non-positive ttl with RangeError', () => {
    assert.throws(() => signToken({ exp: 1 }, { secret: SECRET, ttlMs: 1_000 }), RangeError)
    assert.throws(() => signToken({ user: 'ana' }, { secret: SECRET, ttlMs: 0 }), RangeError)
    assert.throws(() => signToken({ user: 'ana' }, { secret: SECRET, ttlMs: Number.POSITIVE_INFINITY }), RangeError)
  })

  it('returns undefined for malformed tokens instead of throwing', () => {
    const payload = Buffer.from(JSON.stringify({ user: 'ana', exp: Date.now() + 60_000 })).toString('base64url')
    const signature = signToken({ user: 'ana' }, { secret: SECRET, ttlMs: 60_000 }).split('.')[1]!
    assert.equal(verifyToken('nodotatall', { secret: SECRET }), undefined)
    assert.equal(verifyToken('a.b.c', { secret: SECRET }), undefined)
    assert.equal(verifyToken('!!!.!!!', { secret: SECRET }), undefined)
    assert.equal(verifyToken(`${Buffer.from('not json').toString('base64url')}.${signature}`, { secret: SECRET }), undefined)
    assert.equal(verifyToken(`${Buffer.from('[1,2]').toString('base64url')}.${signature}`, { secret: SECRET }), undefined)
    assert.equal(verifyToken(`${payload}.`, { secret: SECRET }), undefined)
    assert.equal(verifyToken(42 as never, { secret: SECRET }), undefined)
  })
})
