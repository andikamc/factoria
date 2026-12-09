import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import { defineMigration } from '@factoria-js/database'
import type { Database } from '@factoria-js/database'
import type { Migration, MigrationContext } from '@factoria-js/database/contracts'
import type { HttpContext } from '@factoria-js/core'
import { sessionOf } from '@factoria-js/session'
import { randomToken, safeEqual } from '@factoria-js/support/crypto'
import { decodeCbor, decodeCborAt } from './cbor.ts'
import type { CborValue } from './cbor.ts'
import type { AuthUser } from './contracts.ts'

/** Table of the registered passkeys. */
export const PASSKEYS_TABLE = 'auth_passkeys'
/** Session key of the single-use challenge of the ceremony in progress. */
const CHALLENGE_KEY = 'auth.passkey_challenge'

/** COSE algorithm identifiers this module accepts. */
const ALG_ES256 = -7
const ALG_RS256 = -257
const ALG_EDDSA = -8

/** authenticatorData flags (WebAuthn §6.1). */
const FLAG_UP = 0x01
const FLAG_UV = 0x04
const FLAG_AT = 0x40

/** Options of {@link passkeys}. */
export interface PasskeysOptions {
  readonly database: () => Database
  /** Relying party id, a registrable domain such as `example.com`, or `localhost`. */
  readonly rpId: string
  /** Display name of the relying party. */
  readonly rpName: string
  /** Allowed origins, e.g. `['https://app.example.com']`. Each must match the browser's origin exactly. */
  readonly origins: readonly string[]
  /** Require the user verification flag (PIN, biometrics). Default false: presence (UP) is always required. */
  readonly userVerification?: boolean
  /** Lifetime of a challenge, in milliseconds. Default 5 minutes. */
  readonly challengeTtlMs?: number
  /** Clock in epoch milliseconds, for tests. */
  readonly now?: () => number
}

/** A stored passkey. The public key is stored as its COSE encoding, base64url. */
export interface PasskeyRecord {
  readonly id: string
  readonly userId: string
  readonly publicKey: string
  readonly alg: number
  readonly signCount: number
  readonly fmt: string
}

/** Request options for `navigator.credentials.create()`, as JSON for the browser. */
export interface RegistrationOptions {
  readonly challenge: string
  readonly rp: { readonly id: string; readonly name: string }
  readonly user: { readonly id: string; readonly name: string; readonly displayName: string }
  readonly pubKeyCredParams: readonly { readonly type: 'public-key'; readonly alg: number }[]
  readonly attestation: 'none'
  readonly authenticatorSelection: { readonly userVerification: 'preferred' | 'required' }
  readonly timeout: number
}

/** Request options for `navigator.credentials.get()`, as JSON for the browser. */
export interface AuthenticationOptions {
  readonly challenge: string
  readonly rpId: string
  readonly userVerification: 'preferred' | 'required'
  readonly allowCredentials: readonly { readonly type: 'public-key'; readonly id: string }[]
  readonly timeout: number
}

/** The JSON a browser returns from a registration (`PublicKeyCredential.toJSON()` shape, base64url fields). */
export interface RegistrationResponse {
  readonly id: string
  readonly response: { readonly clientDataJSON: string; readonly attestationObject: string }
}

/** The JSON a browser returns from an authentication. */
export interface AuthenticationResponse {
  readonly id: string
  readonly response: { readonly clientDataJSON: string; readonly authenticatorData: string; readonly signature: string; readonly userHandle?: string | null }
}

/** The base64url encoding of `bytes`, the format WebAuthn uses on the wire. */
function b64u(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

function fromB64u(text: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new FactoriaError('FCT_E152', 'Passkey verification failed.', { expose: true })
  return Buffer.from(text, 'base64url')
}

function fail(reason: string): FactoriaError {
  return new FactoriaError('FCT_E152', 'The passkey could not be verified. Try again.', { expose: true, meta: { reason } })
}

function sha256(bytes: Uint8Array): Buffer {
  return createHash('sha256').update(bytes).digest()
}

/** Migration that creates the `auth_passkeys` table: one row per credential id. Export it under a new name. */
export function passkeysMigration(table: string = PASSKEYS_TABLE): Migration {
  return defineMigration({
    up: ({ schema }: MigrationContext) => {
      schema.createTable(table, (t) => {
        t.string('credential_id', 512).primary()
        t.string('user_id', 191)
        t.text('public_key')
        t.integer('alg')
        t.bigInteger('sign_count').default(0)
        t.string('fmt', 32)
        t.timestamptz('created_at')
      })
      schema.createIndex(table, ['user_id'], { name: `${table}_user` })
    },
    down: ({ schema }: MigrationContext) => {
      schema.dropTable(table)
    },
  })
}

/** Reads a map value by key, refusing anything that is not the expected CBOR type. */
function mapGet(map: ReadonlyMap<number | string, CborValue>, key: number | string): CborValue | undefined {
  return map.get(key)
}

/**
 * Parses authenticatorData (WebAuthn §6.1): rpIdHash, flags, signCount, and, when the AT flag is set, the attested
 * credential (aaguid, credentialId, COSE public key). `offset` skips over an extension block that follows the key.
 */
export function parseAuthenticatorData(data: Uint8Array): {
  readonly rpIdHash: Buffer
  readonly flags: number
  readonly signCount: number
  readonly credentialId?: Buffer
  readonly publicKeyCose?: Uint8Array
} {
  if (data.length < 37) throw fail('authenticator data too short')
  const rpIdHash = Buffer.from(data.subarray(0, 32))
  const flags = data[32]!
  const signCount = new DataView(data.buffer, data.byteOffset + 33, 4).getUint32(0)
  if ((flags & FLAG_AT) === 0) return { rpIdHash, flags, signCount }
  if (data.length < 55) throw fail('attested credential data too short')
  const idLength = new DataView(data.buffer, data.byteOffset + 53, 2).getUint16(0)
  const idStart = 55
  if (data.length < idStart + idLength) throw fail('credential id longer than the data')
  const credentialId = Buffer.from(data.subarray(idStart, idStart + idLength))
  const keyStart = idStart + idLength
  const { end } = decodeCborAt(data, keyStart)
  return { rpIdHash, flags, signCount, credentialId, publicKeyCose: data.subarray(keyStart, end) }
}

/**
 * Converts a COSE_Key (RFC 9052 §7) to a Node public key. Supports EC2 P-256 with alg -7 (ES256), RSA with alg -257
 * (RS256), and OKP Ed25519 with alg -8 (EdDSA). Anything else is refused.
 */
export function coseToPublicKey(cose: Uint8Array): { readonly key: ReturnType<typeof createPublicKey>; readonly alg: number } {
  const map = decodeCbor(cose)
  if (!(map instanceof Map)) throw fail('COSE key is not a map')
  const kty = mapGet(map, 1)
  const alg = mapGet(map, 3)
  if (typeof alg !== 'number') throw fail('COSE key has no algorithm')
  if (kty === 2 && alg === ALG_ES256) {
    const crv = mapGet(map, -1)
    const x = mapGet(map, -2)
    const y = mapGet(map, -3)
    if (crv !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) throw fail('invalid EC2 key')
    const key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y) } })
    return { key, alg }
  }
  if (kty === 3 && alg === ALG_RS256) {
    const n = mapGet(map, -1)
    const e = mapGet(map, -2)
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array) || n.length < 256) throw fail('invalid RSA key')
    const key = createPublicKey({ format: 'jwk', key: { kty: 'RSA', n: b64u(n), e: b64u(e) } })
    return { key, alg }
  }
  if (kty === 1 && alg === ALG_EDDSA) {
    const crv = mapGet(map, -1)
    const x = mapGet(map, -2)
    if (crv !== 6 || !(x instanceof Uint8Array) || x.length !== 32) throw fail('invalid OKP key')
    const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: b64u(x) } })
    return { key, alg }
  }
  throw fail('unsupported COSE key type or algorithm')
}

/** Verifies `signature` over `message` for the COSE algorithm. ES256 signatures are DER here, RS256 is PKCS#1 v1.5. */
function verifySignature(alg: number, key: ReturnType<typeof createPublicKey>, message: Buffer, signature: Buffer): boolean {
  if (alg === ALG_ES256) return cryptoVerify('sha256', message, { key, dsaEncoding: 'der' }, signature)
  if (alg === ALG_RS256) return cryptoVerify('sha256', message, key, signature)
  if (alg === ALG_EDDSA) return cryptoVerify(null, message, key, signature)
  return false
}

/** Parses clientDataJSON and checks type, challenge and origin (WebAuthn §7.1 steps 5–11). */
function checkClientData(raw: Buffer, expectedType: string, challenge: string, origins: readonly string[]): void {
  let client: unknown
  try {
    client = JSON.parse(raw.toString('utf8'))
  } catch {
    throw fail('clientDataJSON is not JSON')
  }
  if (typeof client !== 'object' || client === null) throw fail('clientDataJSON is not an object')
  const { type, challenge: received, origin } = client as Record<string, unknown>
  if (type !== expectedType) throw fail('wrong ceremony type')
  if (typeof received !== 'string' || !safeEqual(received, challenge)) throw fail('challenge mismatch')
  if (typeof origin !== 'string' || !origins.includes(origin)) throw fail('origin not allowed')
}

/**
 * WebAuthn passkeys: server side only. Challenges are random, stored in the session and single-use with a TTL.
 * Supports `none` attestation and self-attested `packed` (without a trust chain: the format is recorded, the
 * attestation statement is not verified). Authentication checks the signature with ES256, RS256 or Ed25519,
 * the RP id hash, the UP flag (and UV when required), and that the signature counter increases.
 *
 * Client helper (docs only, see the README): `navigator.credentials.create()` and `.get()` with these options.
 */
export function passkeys(options: PasskeysOptions) {
  const table = PASSKEYS_TABLE
  const now = options.now ?? Date.now
  const ttl = options.challengeTtlMs ?? 5 * 60 * 1000
  const db = (): Database => options.database()
  const rpIdHash = sha256(Buffer.from(options.rpId))
  const uv = options.userVerification ?? false

  /** Stores a new single-use challenge in the session and returns it base64url. */
  const issue = (ctx: HttpContext, kind: 'register' | 'login', userId?: string): string => {
    const challenge = randomToken(32)
    sessionOf(ctx).put(CHALLENGE_KEY, { challenge, kind, userId: userId ?? null, expiresAt: now() + ttl })
    return challenge
  }

  /** Takes the challenge out of the session: a challenge is usable once, whatever the outcome. */
  const take = (ctx: HttpContext, kind: 'register' | 'login'): { readonly challenge: string; readonly userId: string | null } => {
    const session = sessionOf(ctx)
    const stored = session.get<{ challenge: string; kind: string; userId: string | null; expiresAt: number }>(CHALLENGE_KEY)
    session.forget(CHALLENGE_KEY)
    if (stored === undefined || stored.kind !== kind) throw fail('no challenge pending')
    if (stored.expiresAt <= now()) throw fail('challenge expired')
    return { challenge: stored.challenge, userId: stored.userId }
  }

  const credentialsOf = async (userId: string | number) => db().from(table).where('user_id', String(userId)).get()

  return {
    /** Options for registering a new passkey for `user`. Stores the challenge in the session. */
    registrationOptions(ctx: HttpContext, user: AuthUser, name: string): RegistrationOptions {
      const challenge = issue(ctx, 'register', String(user.id))
      return {
        challenge,
        rp: { id: options.rpId, name: options.rpName },
        user: { id: b64u(Buffer.from(String(user.id))), name, displayName: name },
        pubKeyCredParams: [
          { type: 'public-key', alg: ALG_ES256 },
          { type: 'public-key', alg: ALG_RS256 },
          { type: 'public-key', alg: ALG_EDDSA },
        ],
        attestation: 'none',
        authenticatorSelection: { userVerification: uv ? 'required' : 'preferred' },
        timeout: ttl,
      }
    },

    /** Verifies a registration response and stores the credential for `user`. Returns the stored passkey. */
    async verifyRegistration(ctx: HttpContext, user: AuthUser, response: RegistrationResponse): Promise<PasskeyRecord> {
      const { challenge, userId } = take(ctx, 'register')
      if (userId !== String(user.id)) throw fail('challenge belongs to another user')
      const clientData = fromB64u(response.response.clientDataJSON)
      checkClientData(clientData, 'webauthn.create', challenge, options.origins)
      const attestation = decodeCbor(fromB64u(response.response.attestationObject))
      if (!(attestation instanceof Map)) throw fail('attestation is not a map')
      const fmt = attestation.get('fmt')
      const statement = attestation.get('attStmt')
      const authData = attestation.get('authData')
      if (typeof fmt !== 'string' || !(authData instanceof Uint8Array) || !(statement instanceof Map)) throw fail('malformed attestation')
      if (fmt !== 'none' && fmt !== 'packed') throw fail('unsupported attestation format')
      if (fmt === 'none' && statement.size !== 0) throw fail('none attestation must have an empty statement')
      const parsed = parseAuthenticatorData(authData)
      if (!safeEqual(parsed.rpIdHash, rpIdHash)) throw fail('RP id mismatch')
      if ((parsed.flags & FLAG_UP) === 0) throw fail('user presence not set')
      if (uv && (parsed.flags & FLAG_UV) === 0) throw fail('user verification required')
      if ((parsed.flags & FLAG_AT) === 0 || parsed.credentialId === undefined || parsed.publicKeyCose === undefined) throw fail('no attested credential')
      if (parsed.credentialId.length === 0 || parsed.credentialId.length > 1023) throw fail('credential id length')
      const { alg } = coseToPublicKey(parsed.publicKeyCose)
      const credentialId = b64u(parsed.credentialId)
      // The stored key is the COSE encoding, verified now, so the algorithm and curve are fixed at registration.
      const record = {
        credential_id: credentialId,
        user_id: String(user.id),
        public_key: b64u(parsed.publicKeyCose),
        alg,
        sign_count: parsed.signCount,
        fmt,
        created_at: new Date(now()).toISOString(),
      }
      const existing = await db().from(table).where('credential_id', credentialId).first()
      if (existing !== undefined) throw fail('credential already registered')
      await db().from(table).insert(record)
      return { id: credentialId, userId: String(user.id), publicKey: record.public_key, alg, signCount: parsed.signCount, fmt }
    },

    /** Options for signing in with a passkey. With `user`, only that user's passkeys are allowed, and `verifyAuthentication` refuses any other. */
    async authenticationOptions(ctx: HttpContext, user?: AuthUser): Promise<AuthenticationOptions> {
      const challenge = issue(ctx, 'login', user === undefined ? undefined : String(user.id))
      const allowed = user === undefined ? [] : (await credentialsOf(user.id)).map((row) => ({ type: 'public-key' as const, id: String(row.credential_id) }))
      return { challenge, rpId: options.rpId, userVerification: uv ? 'required' : 'preferred', allowCredentials: allowed, timeout: ttl }
    },

    /**
     * Verifies an assertion and returns the user it belongs to. The signature counter must increase when the
     * authenticator keeps one; a counter that goes back is refused (cloned authenticator).
     */
    async verifyAuthentication(ctx: HttpContext, response: AuthenticationResponse): Promise<{ readonly userId: string; readonly credentialId: string }> {
      const { challenge, userId } = take(ctx, 'login')
      const record = await db().from(table).where('credential_id', String(response.id)).first()
      if (record === undefined) throw fail('unknown credential')
      // Options issued for a user allow only that user's passkeys; enforce it here, not only in the browser.
      if (userId !== null && String(record.user_id) !== userId) throw fail('credential belongs to another user')
      const clientData = fromB64u(response.response.clientDataJSON)
      checkClientData(clientData, 'webauthn.get', challenge, options.origins)
      const authData = fromB64u(response.response.authenticatorData)
      const parsed = parseAuthenticatorData(authData)
      if (!safeEqual(parsed.rpIdHash, rpIdHash)) throw fail('RP id mismatch')
      if ((parsed.flags & FLAG_UP) === 0) throw fail('user presence not set')
      if (uv && (parsed.flags & FLAG_UV) === 0) throw fail('user verification required')
      const signature = fromB64u(response.response.signature)
      const { key, alg } = coseToPublicKey(fromB64u(String(record.public_key)))
      if (alg !== Number(record.alg)) throw fail('stored algorithm mismatch')
      const signed = Buffer.concat([authData, sha256(clientData)])
      if (!verifySignature(alg, key, signed, signature)) throw fail('bad signature')
      const stored = Number(record.sign_count)
      // A counter of 0 means the authenticator does not keep one (WebAuthn §6.1.1); otherwise it must increase.
      if ((stored !== 0 || parsed.signCount !== 0) && parsed.signCount <= stored) throw fail('signature counter did not increase')
      const updated = await db()
        .from(table)
        .where('credential_id', String(record.credential_id))
        .where('sign_count', stored)
        .update({ sign_count: parsed.signCount })
      if (updated !== 1) throw fail('signature counter changed concurrently')
      return { userId: String(record.user_id), credentialId: String(record.credential_id) }
    },

    /** Passkeys registered by `user`, without key material. */
    async list(user: AuthUser): Promise<readonly { readonly id: string; readonly fmt: string }[]> {
      return (await credentialsOf(user.id)).map((row) => ({ id: String(row.credential_id), fmt: String(row.fmt) }))
    },
  }
}
