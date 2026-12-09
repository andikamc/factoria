import assert from 'node:assert/strict'
import { createHash, createPublicKey, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { describe, it } from 'node:test'
import { createDatabaseManager, createMigrator, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { Migration } from '@factoria-js/database/contracts'
import { FactoriaError, createEncrypter } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import { CborError, base32Decode, base32Encode, decodeCbor, magicLinksMigration, passkeysMigration, totp, totpMfaMigration } from '../src/index.ts'
import { coseToPublicKey, parseAuthenticatorData, passkeys } from '../src/passkeys.ts'
import { magicLinks } from '../src/magic-links.ts'
import { totpMfa } from '../src/mfa.ts'

/** RFC 6238 Appendix B: the SHA-1 secret is the ASCII "12345678901234567890", 8 digits. */
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890'))

const sessionStub = () => {
  const data = new Map<string, unknown>()
  const session = {
    get: (key: string) => data.get(key),
    put: (key: string, value: unknown) => void data.set(key, value),
    pull: (key: string) => {
      const value = data.get(key)
      data.delete(key)
      return value
    },
    forget: (key: string) => void data.delete(key),
    regenerate: async () => undefined,
  }
  return { session, data, ctx: { state: { 'factoria.session': session } } as unknown as HttpContext }
}

/** Minimal CBOR encoder for the test fixtures (definite lengths, small values only). */
function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n])
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n])
  const b = Buffer.alloc(3)
  b[0] = (major << 5) | 25
  b.writeUInt16BE(n, 1)
  return b
}
const cborInt = (n: number) => (n >= 0 ? head(0, n) : head(1, -1 - n))
const cborBytes = (b: Buffer) => Buffer.concat([head(2, b.length), b])
const cborText = (s: string) => Buffer.concat([head(3, Buffer.byteLength(s)), Buffer.from(s)])
const cborMap = (entries: [Buffer, Buffer][]) => Buffer.concat([head(5, entries.length), ...entries.flat()])

function sha256(b: Buffer): Buffer {
  return createHash('sha256').update(b).digest()
}

function authData(rpId: string, flags: number, counter: number, cose?: Buffer, credentialId?: Buffer): Buffer {
  const parts = [sha256(Buffer.from(rpId)), Buffer.from([flags]), Buffer.alloc(4)]
  parts[2]!.writeUInt32BE(counter)
  if (cose !== undefined && credentialId !== undefined) {
    const id = Buffer.alloc(2)
    id.writeUInt16BE(credentialId.length)
    parts.push(Buffer.alloc(16), id, credentialId, cose)
  }
  return Buffer.concat(parts)
}

function ec256Cose(publicKeyPem: string): Buffer {
  const jwk = createPublicKey(publicKeyPem).export({ format: 'jwk' }) as { x: string; y: string }
  return cborMap([
    [cborInt(1), cborInt(2)],
    [cborInt(3), cborInt(-7)],
    [cborInt(-1), cborInt(1)],
    [cborInt(-2), cborBytes(Buffer.from(jwk.x, 'base64url'))],
    [cborInt(-3), cborBytes(Buffer.from(jwk.y, 'base64url'))],
  ])
}

function rs256Cose(publicKeyPem: string): Buffer {
  const jwk = createPublicKey(publicKeyPem).export({ format: 'jwk' }) as { n: string; e: string }
  return cborMap([
    [cborInt(1), cborInt(3)],
    [cborInt(3), cborInt(-257)],
    [cborInt(-1), cborBytes(Buffer.from(jwk.n, 'base64url'))],
    [cborInt(-2), cborBytes(Buffer.from(jwk.e, 'base64url'))],
  ])
}

const EC = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 })
const ORIGIN = 'https://app.example.test'
const RP = 'app.example.test'

function clientData(type: string, challenge: string, origin = ORIGIN): Buffer {
  return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
}

async function setupDb() {
  return createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
}

async function migrate(db: ReturnType<typeof createDatabaseManager>, names: Record<string, () => Migration>) {
  await createMigrator({ database: db, migrations: names }).migrate()
}

describe('TOTP (RFC 6238 Appendix B)', () => {
  const vectors: [number, string][] = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ]
  for (const [time, expected] of vectors) {
    it(`matches the RFC vector at T=${time} (8 digits, SHA-1)`, () => {
      assert.equal(totp.code(RFC_SECRET, { digits: 8, now: time * 1000 }), expected)
    })
  }

  it('accepts the current step and one step either side, refuses two steps away', () => {
    const now = 1_000_000_000_000
    const code = totp.code(RFC_SECRET, { now })
    assert.equal(totp.verify(RFC_SECRET, code, { now }) !== undefined, true)
    assert.equal(totp.verify(RFC_SECRET, totp.code(RFC_SECRET, { now: now - 30_000 }), { now }) !== undefined, true)
    assert.equal(totp.verify(RFC_SECRET, totp.code(RFC_SECRET, { now: now + 60_000 }), { now }), undefined)
  })

  it('rejects malformed codes without comparing them', () => {
    assert.equal(totp.verify(RFC_SECRET, '12345', { now: 59_000 }), undefined)
    assert.equal(totp.verify(RFC_SECRET, 'abcdef', { now: 59_000 }), undefined)
  })

  it('round-trips base32 and generates 20-byte secrets', () => {
    const secret = totp.generateSecret()
    assert.equal(base32Decode(secret).length, 20)
    assert.deepEqual(base32Decode(base32Encode(Buffer.from('hello'))), Buffer.from('hello'))
  })

  it('builds an otpauth URI with the issuer and account', () => {
    const uri = totp.uri({ secret: RFC_SECRET, account: 'ann@example.test', issuer: 'Factoria' })
    assert.ok(uri.startsWith('otpauth://totp/Factoria:ann%40example.test?'))
    assert.match(uri, /secret=/)
  })
})

describe('CBOR decoder', () => {
  it('decodes the subset WebAuthn needs', () => {
    const value = decodeCbor(cborMap([[cborText('fmt'), cborText('none')], [cborInt(-1), cborBytes(Buffer.from([1, 2]))]]))
    assert.ok(value instanceof Map)
    assert.equal(value.get('fmt'), 'none')
  })

  it('rejects trailing bytes, floats, tags and non-shortest integers', () => {
    assert.throws(() => decodeCbor(Buffer.from([0x00, 0x00])), CborError)
    assert.throws(() => decodeCbor(Buffer.from([0xf9, 0x00, 0x00])), CborError)
    assert.throws(() => decodeCbor(Buffer.from([0xc0, 0x00])), CborError)
    assert.throws(() => decodeCbor(Buffer.from([0x18, 0x05])), CborError)
  })

  it('rejects truncated input, deep nesting and oversize arrays without crashing', () => {
    assert.throws(() => decodeCbor(Buffer.from([0x58, 0x20, 0x01])), CborError)
    assert.throws(() => decodeCbor(Buffer.alloc(0)), CborError)
    assert.throws(() => decodeCbor(Buffer.from(Array(12).fill(0x81).concat([0x00]))), CborError)
    assert.throws(() => decodeCbor(Buffer.from([0x9a, 0xff, 0xff, 0xff, 0xff])), CborError)
  })

  it('rejects duplicate map keys and non-scalar keys', () => {
    assert.throws(() => decodeCbor(cborMap([[cborInt(1), cborInt(2)], [cborInt(1), cborInt(3)]])), CborError)
    assert.throws(() => decodeCbor(Buffer.from([0xa1, 0x80, 0x00])), CborError)
  })

  it('rejects invalid UTF-8 in text strings', () => {
    assert.throws(() => decodeCbor(Buffer.from([0x61, 0xff])), CborError)
  })
})

async function passkeyFixture() {
  const db = await setupDb()
  await migrate(db, { passkeysMigration })
  const clock = 1_700_000_000_000
  const pk = passkeys({ database: () => db, rpId: RP, rpName: 'Factoria', origins: [ORIGIN], now: () => clock })
  const user = { id: 7 }
  return { db, pk, user }
}

describe('passkeys (WebAuthn, server side)', () => {
  const fixture = passkeyFixture

  it('registers an ES256 passkey with fmt none and verifies a later assertion', async () => {
    const { pk, user } = await fixture()
    const { session, ctx } = sessionStub()
    const opts = pk.registrationOptions(ctx, user, 'ann')
    const cose = ec256Cose(EC.publicKey.export({ type: 'spki', format: 'pem' }) as string)
    const credentialId = Buffer.from('cred-es256-0001')
    const attestedAuth = authData(RP, 0x45, 0, cose, credentialId)
    const attestation = cborMap([
      [cborText('fmt'), cborText('none')],
      [cborText('attStmt'), cborMap([])],
      [cborText('authData'), cborBytes(attestedAuth)],
    ])
    const registration = {
      id: credentialId.toString('base64url'),
      response: { clientDataJSON: clientData('webauthn.create', opts.challenge).toString('base64url'), attestationObject: attestation.toString('base64url') },
    }
    const stored = await pk.verifyRegistration(ctx, user, registration)
    assert.equal(stored.alg, -7)
    assert.equal(stored.fmt, 'none')

    const again = await pk.authenticationOptions(ctx, user)
    const cd = clientData('webauthn.get', again.challenge)
    const ad = authData(RP, 0x05, 1)
    const signature = cryptoSign('sha256', Buffer.concat([ad, sha256(cd)]), { key: EC.privateKey, dsaEncoding: 'der' })
    const result = await pk.verifyAuthentication(ctx, {
      id: credentialId.toString('base64url'),
      response: { clientDataJSON: cd.toString('base64url'), authenticatorData: ad.toString('base64url'), signature: signature.toString('base64url') },
    })
    assert.equal(result.userId, '7')
    void session
  })

  it('verifies an RS256 assertion', async () => {
    const { db, pk, user } = await fixture()
    const { ctx } = sessionStub()
    const cose = rs256Cose(RSA.publicKey.export({ type: 'spki', format: 'pem' }) as string)
    const id = Buffer.from('cred-rs256-0001')
    await db.from('auth_passkeys').insert({ credential_id: id.toString('base64url'), user_id: '7', public_key: cose.toString('base64url'), alg: -257, sign_count: 0, fmt: 'none', created_at: new Date().toISOString() })
    const opts = await pk.authenticationOptions(ctx, user)
    const cd = clientData('webauthn.get', opts.challenge)
    const ad = authData(RP, 0x05, 3)
    const signature = cryptoSign('sha256', Buffer.concat([ad, sha256(cd)]), RSA.privateKey)
    const result = await pk.verifyAuthentication(ctx, {
      id: id.toString('base64url'),
      response: { clientDataJSON: cd.toString('base64url'), authenticatorData: ad.toString('base64url'), signature: signature.toString('base64url') },
    })
    assert.equal(result.userId, '7')
  })

  it('refuses a wrong origin, a wrong challenge, a wrong RP id and a replayed challenge', async () => {
    const { db, pk, user } = await fixture()
    const { ctx } = sessionStub()
    const cose = ec256Cose(EC.publicKey.export({ type: 'spki', format: 'pem' }) as string)
    await db.from('auth_passkeys').insert({ credential_id: 'abc', user_id: '7', public_key: cose.toString('base64url'), alg: -7, sign_count: 0, fmt: 'none', created_at: new Date().toISOString() })
    const attempt = async (challenge: string, origin: string, rp: string) => {
      const cd = clientData('webauthn.get', challenge, origin)
      const ad = authData(rp, 0x05, 1)
      const signature = cryptoSign('sha256', Buffer.concat([ad, sha256(cd)]), { key: EC.privateKey, dsaEncoding: 'der' })
      return pk.verifyAuthentication(ctx, { id: 'abc', response: { clientDataJSON: cd.toString('base64url'), authenticatorData: ad.toString('base64url'), signature: signature.toString('base64url') } })
    }
    const opts = await pk.authenticationOptions(ctx, user)
    await assert.rejects(attempt(opts.challenge, 'https://evil.test', RP), (e: FactoriaError) => e.code === 'FCT_E152')
    const opts2 = await pk.authenticationOptions(ctx, user)
    await assert.rejects(attempt('wrong-challenge', ORIGIN, RP), (e: FactoriaError) => e.code === 'FCT_E152')
    const opts3 = await pk.authenticationOptions(ctx, user)
    await assert.rejects(attempt(opts3.challenge, ORIGIN, 'other.test'), (e: FactoriaError) => e.code === 'FCT_E152')
    void opts2
    // The challenge is single-use: the one already consumed above cannot be used again.
    await assert.rejects(attempt(opts3.challenge, ORIGIN, RP), (e: FactoriaError) => e.code === 'FCT_E152')
  })

  it('refuses a signature counter that does not increase (cloned authenticator)', async () => {
    const { db, pk, user } = await fixture()
    const { ctx } = sessionStub()
    const cose = ec256Cose(EC.publicKey.export({ type: 'spki', format: 'pem' }) as string)
    await db.from('auth_passkeys').insert({ credential_id: 'ctr', user_id: '7', public_key: cose.toString('base64url'), alg: -7, sign_count: 5, fmt: 'none', created_at: new Date().toISOString() })
    const opts = await pk.authenticationOptions(ctx, user)
    const cd = clientData('webauthn.get', opts.challenge)
    const ad = authData(RP, 0x05, 5)
    const signature = cryptoSign('sha256', Buffer.concat([ad, sha256(cd)]), { key: EC.privateKey, dsaEncoding: 'der' })
    await assert.rejects(
      pk.verifyAuthentication(ctx, { id: 'ctr', response: { clientDataJSON: cd.toString('base64url'), authenticatorData: ad.toString('base64url'), signature: signature.toString('base64url') } }),
      (e: FactoriaError) => e.code === 'FCT_E152',
    )
  })

  it('a challenge issued for one user does not sign in another user’s passkey; a usernameless challenge accepts any', async () => {
    const { db, pk, user } = await fixture()
    const { ctx } = sessionStub()
    const cose = ec256Cose(EC.publicKey.export({ type: 'spki', format: 'pem' }) as string)
    await db.from('auth_passkeys').insert({ credential_id: 'other', user_id: '8', public_key: cose.toString('base64url'), alg: -7, sign_count: 0, fmt: 'none', created_at: new Date().toISOString() })
    const assertWith = (challenge: string, counter: number) => {
      const cd = clientData('webauthn.get', challenge)
      const ad = authData(RP, 0x05, counter)
      const signature = cryptoSign('sha256', Buffer.concat([ad, sha256(cd)]), { key: EC.privateKey, dsaEncoding: 'der' })
      return pk.verifyAuthentication(ctx, { id: 'other', response: { clientDataJSON: cd.toString('base64url'), authenticatorData: ad.toString('base64url'), signature: signature.toString('base64url') } })
    }
    const forUser7 = await pk.authenticationOptions(ctx, user)
    await assert.rejects(assertWith(forUser7.challenge, 1), (e: FactoriaError) => e.code === 'FCT_E152')
    const usernameless = await pk.authenticationOptions(ctx)
    assert.equal((await assertWith(usernameless.challenge, 2)).userId, '8')
  })

  it('refuses a missing user-presence flag and a forged signature', async () => {
    const { db, pk, user } = await fixture()
    const { ctx } = sessionStub()
    const cose = ec256Cose(EC.publicKey.export({ type: 'spki', format: 'pem' }) as string)
    await db.from('auth_passkeys').insert({ credential_id: 'up', user_id: '7', public_key: cose.toString('base64url'), alg: -7, sign_count: 0, fmt: 'none', created_at: new Date().toISOString() })
    const opts = await pk.authenticationOptions(ctx, user)
    const cd = clientData('webauthn.get', opts.challenge)
    const ad = authData(RP, 0x00, 1)
    const signature = cryptoSign('sha256', Buffer.concat([ad, sha256(cd)]), { key: EC.privateKey, dsaEncoding: 'der' })
    await assert.rejects(
      pk.verifyAuthentication(ctx, { id: 'up', response: { clientDataJSON: cd.toString('base64url'), authenticatorData: ad.toString('base64url'), signature: signature.toString('base64url') } }),
      (e: FactoriaError) => e.code === 'FCT_E152',
    )
  })

  it('refuses unsupported COSE algorithms and parses authenticator data strictly', () => {
    const es384 = cborMap([[cborInt(1), cborInt(2)], [cborInt(3), cborInt(-35)], [cborInt(-1), cborInt(2)], [cborInt(-2), cborBytes(Buffer.alloc(48))], [cborInt(-3), cborBytes(Buffer.alloc(48))]])
    assert.throws(() => coseToPublicKey(es384), (e: FactoriaError) => e.code === 'FCT_E152')
    assert.throws(() => parseAuthenticatorData(Buffer.alloc(10)), (e: FactoriaError) => e.code === 'FCT_E152')
    assert.ok(createHash)
  })
})

describe('magic links', () => {
  it('stores only a hash, works once, and expires', async () => {
    const db = await setupDb()
    await migrate(db, { magicLinksMigration })
    let clock = 1_000_000
    const sessionCalls: unknown[] = []
    const link = magicLinks({
      database: () => db,
      session: { login: async (_ctx: HttpContext, user: { id: string | number }) => void sessionCalls.push(user.id) },
      findById: async (id) => ({ id }),
      baseUrl: 'https://app.example.test/login/magic',
      now: () => clock,
    })
    const created = await link.create({ id: 9 }, { ttlMs: 60_000, redirect: '/dashboard' })
    assert.match(created.url, /token=/)
    const stored = await db.from('auth_magic_links').firstOrFail()
    assert.notEqual(stored.token_hash, created.token, 'only the hash is stored')
    assert.equal(stored.token_hash, createHash('sha256').update(created.token).digest('hex'))

    const { ctx } = sessionStub()
    const consumed = await link.consume(ctx, created.token)
    assert.equal(consumed.redirect, '/dashboard')
    assert.deepEqual(sessionCalls, ['9'])
    await assert.rejects(link.consume(ctx, created.token), (e: FactoriaError) => e.code === 'FCT_E153', 'single use')

    const expiring = await link.create({ id: 9 }, { ttlMs: 60_000 })
    clock += 60_001
    await assert.rejects(link.consume(ctx, expiring.token), (e: FactoriaError) => e.code === 'FCT_E153', 'expired')
    await assert.rejects(link.consume(ctx, 'forged'), (e: FactoriaError) => e.code === 'FCT_E153')
  })

  it('refuses open redirects', async () => {
    const db = await setupDb()
    await migrate(db, { magicLinksMigration })
    const link = magicLinks({ database: () => db, session: { login: async () => undefined }, findById: async (id) => ({ id }), baseUrl: 'https://app.example.test/m' })
    await assert.rejects(link.create({ id: 1 }, { redirect: '//evil.test' }), (e: FactoriaError) => e.code === 'FCT_E024')
    await assert.rejects(link.create({ id: 1 }, { redirect: 'https://evil.test' }), (e: FactoriaError) => e.code === 'FCT_E024')
  })
})

describe('TOTP MFA', () => {
  it('enrols, confirms, requires a fresh code, refuses replay, and consumes recovery codes once', async () => {
    const db = await setupDb()
    await migrate(db, { totpMfaMigration })
    let clock = 1_700_000_000_000
    const encrypter = createEncrypter({ key: `base64:${Buffer.alloc(32, 7).toString('base64')}` })
    const mfa = totpMfa({ database: () => db, encrypter, now: () => clock })
    const user = { id: 3 }
    const enrol = await mfa.enrol(user, 'ann@example.test', 'Factoria')
    assert.equal(enrol.recoveryCodes.length, 10)
    const stored = await db.from('auth_mfa').firstOrFail()
    assert.ok(!String(stored.secret_encrypted).includes(enrol.secret), 'the secret is encrypted at rest')

    await mfa.confirm(user, totp.code(enrol.secret, { now: clock }))
    assert.equal((await mfa.status(user)).enrolled, true)

    // The confirm() step is spent; a sign-in needs the code of a later step.
    clock += 30_000
    const { ctx } = sessionStub()
    assert.equal(await mfa.begin(ctx, user), true)
    const code = totp.code(enrol.secret, { now: clock })
    await mfa.verify(ctx, user, code)
    assert.equal(mfa.passed(ctx, user), true)

    // Replay: the same step cannot be used again in a fresh sign-in.
    await mfa.begin(ctx, user)
    await assert.rejects(mfa.verify(ctx, user, code), (e: FactoriaError) => e.code === 'FCT_E151', 'replayed code')

    // Recovery code: works once.
    const recovery = enrol.recoveryCodes[0]!
    await assert.rejects(mfa.verify(ctx, user, '000000'), (e: FactoriaError) => e.code === 'FCT_E151')
    await mfa.verify(ctx, user, recovery)
    await mfa.begin(ctx, user)
    await assert.rejects(mfa.verify(ctx, user, recovery), (e: FactoriaError) => e.code === 'FCT_E151', 'recovery code is single use')
    assert.equal((await mfa.status(user)).recoveryCodesLeft, 9)
    assert.ok(!(await db.from('auth_mfa_recovery_codes').get()).some((row) => String(row.code_hash).includes(recovery)))
  })

  it('treats a user without MFA as signed in (begin does nothing)', async () => {
    const db = await setupDb()
    await migrate(db, { totpMfaMigration })
    const mfa = totpMfa({ database: () => db, encrypter: createEncrypter({ key: `base64:${Buffer.alloc(32, 1).toString('base64')}` }) })
    const { ctx } = sessionStub()
    assert.equal(await mfa.begin(ctx, { id: 99 }), false)
    assert.equal((await mfa.status({ id: 99 })).enrolled, false)
  })
})

describe('base32 fixtures', () => {
  it('is deterministic for the RFC secret', () => {
    assert.equal(RFC_SECRET, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
    assert.ok(createHash('sha256').update(RFC_SECRET).digest('hex').length === 64)
  })
})
